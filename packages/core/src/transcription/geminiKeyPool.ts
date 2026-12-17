/**
 * Multi-key Gemini API key extractor & automatic per-(key, model) failover/rotation pool.
 *
 * Supports:
 * - Google AI Studio keys (`AIza...`)
 * - 2026 Google API keys (`AQ.A...`, 53 chars)
 * - Messy multi-line pastes (e.g. `api_key\nkey 1\nAQ.A...\nkey 2...` or comma-separated)
 * - Synthetic test keys in unit tests (e.g. `"test-gemini"`)
 *
 * Tracks rate-limit (429/503) cooldowns PER (KEY, MODEL) bucket because Google AI Studio enforces
 * separate free-tier RPD & RPM quotas per model — unlocking 3× capacity across
 * `gemini-3.5-flash-lite` + `gemini-3.1-flash-lite` + `gemini-3.8-flash` on the same keys!
 * Auth/project-disabled errors (403/401) still disable that key globally across all models.
 */

const REAL_GOOGLE_KEY_REGEX = /(?:AIza[0-9A-Za-z_-]{25,}|AQ\.[0-9A-Za-z._-]{25,})/g;

export function extractGeminiApiKeys(raw: string | undefined | null): string[] {
  if (!raw || !raw.trim()) return [];
  const trimmed = raw.trim();

  const matched = trimmed.match(REAL_GOOGLE_KEY_REGEX);
  if (matched && matched.length > 0) {
    return Array.from(new Set(matched.map((k) => k.trim())));
  }

  const tokens = trimmed
    .split(/[\s,;]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 4 && !/^(api_key|key|keys|\d+)$/i.test(t));

  return Array.from(new Set(tokens));
}

export function countGeminiApiKeys(raw: string | undefined | null): number {
  return extractGeminiApiKeys(raw).length;
}

export interface KeyPoolStatusEntry {
  keyIndex: number; // 1-based display index
  prefix: string; // Safe 4-char prefix only (e.g. "AQ.A…") — NEVER exposes key secret
  status: "active" | "cooldown" | "disabled";
  callsInSession: number;
  lastErrorStatus?: number;
  cooldownSecRemaining: number;
}

interface KeyHealth {
  cooldownUntilMs: number;
  lastErrorStatus?: number;
}

function bucketId(key: string, model?: string): string {
  return model ? `${key}::${model.toLowerCase().trim()}` : key;
}

class GeminiKeyPoolManager {
  // Per-(key, model) temporary cooldowns (429 / 503 / timeout)
  private modelHealth = new Map<string, KeyHealth>();
  // Global per-key permanent/long disables (403 / 401)
  private keyDisabled = new Map<string, KeyHealth>();
  private callCounts = new Map<string, number>();
  private rrCursor = 0;

  /**
   * Returns keys ordered with healthy (non-cooling-down) keys for `model` first in round-robin order,
   * followed by keys closest to exiting cooldown if every key is currently cooling down.
   */
  getOrderedKeys(raw: string, model?: string): string[] {
    const keys = extractGeminiApiKeys(raw);
    if (keys.length <= 1) return keys;

    const now = Date.now();
    const start = this.rrCursor % keys.length;
    this.rrCursor = (this.rrCursor + 1) % keys.length;
    const rotated = [...keys.slice(start), ...keys.slice(0, start)];

    const healthy: string[] = [];
    const cooling: Array<{ key: string; until: number; disabled: boolean }> = [];

    for (const k of rotated) {
      const dis = this.keyDisabled.get(k);
      if (dis && now < dis.cooldownUntilMs) {
        cooling.push({ key: k, until: dis.cooldownUntilMs, disabled: true });
        continue;
      }
      const mh = this.modelHealth.get(bucketId(k, model));
      if (!mh || now >= mh.cooldownUntilMs) {
        healthy.push(k);
      } else {
        cooling.push({ key: k, until: mh.cooldownUntilMs, disabled: false });
      }
    }

    if (healthy.length > 0) {
      return healthy;
    }

    const nonPermanent = cooling.filter((c) => !c.disabled);
    const list = nonPermanent.length > 0 ? nonPermanent : cooling;
    return list.sort((a, b) => a.until - b.until).map((c) => c.key);
  }

  /**
   * Checks whether at least one key is currently healthy (not cooling down / disabled) for `model`.
   */
  hasHealthyKeyForModel(raw: string, model: string): boolean {
    const keys = extractGeminiApiKeys(raw);
    const now = Date.now();
    return keys.some((k) => {
      const dis = this.keyDisabled.get(k);
      if (dis && now < dis.cooldownUntilMs) return false;
      const mh = this.modelHealth.get(bucketId(k, model));
      return !mh || now >= mh.cooldownUntilMs;
    });
  }

  markSuccess(key: string, model?: string): void {
    this.keyDisabled.delete(key);
    this.modelHealth.delete(bucketId(key, model));
    this.callCounts.set(key, (this.callCounts.get(key) ?? 0) + 1);
  }

  markFailure(key: string, status: number, retryAfterSec?: number, model?: string): void {
    const now = Date.now();
    if (status === 403 || status === 401) {
      this.keyDisabled.set(key, {
        cooldownUntilMs: now + 1800 * 1000,
        lastErrorStatus: status,
      });
      return;
    }

    let cooldownSec = 30;
    if (status === 429) {
      cooldownSec =
        Number.isFinite(retryAfterSec) && (retryAfterSec ?? 0) > 0
          ? Math.min(300, retryAfterSec!)
          : 60;
    } else if (status === 503 || status === 500 || status === 408) {
      cooldownSec = 15;
    }

    this.modelHealth.set(bucketId(key, model), {
      cooldownUntilMs: now + cooldownSec * 1000,
      lastErrorStatus: status,
    });
  }

  getStatusSnapshot(raw: string, model?: string): KeyPoolStatusEntry[] {
    const keys = extractGeminiApiKeys(raw);
    const now = Date.now();
    return keys.map((k, idx) => {
      const dis = this.keyDisabled.get(k);
      if (dis && now < dis.cooldownUntilMs) {
        return {
          keyIndex: idx + 1,
          prefix: `${k.slice(0, 4)}…`,
          status: "disabled",
          callsInSession: this.callCounts.get(k) ?? 0,
          lastErrorStatus: dis.lastErrorStatus,
          cooldownSecRemaining: Math.max(0, Math.ceil((dis.cooldownUntilMs - now) / 1000)),
        };
      }

      // Check either specific model or any active model cooldown for this key
      let activeCooldown: KeyHealth | undefined;
      if (model) {
        const mh = this.modelHealth.get(bucketId(k, model));
        if (mh && now < mh.cooldownUntilMs) activeCooldown = mh;
      } else {
        for (const [bk, mh] of this.modelHealth.entries()) {
          if ((bk === k || bk.startsWith(`${k}::`)) && now < mh.cooldownUntilMs) {
            if (!activeCooldown || mh.cooldownUntilMs < activeCooldown.cooldownUntilMs) {
              activeCooldown = mh;
            }
          }
        }
      }

      const cooling = Boolean(activeCooldown);
      const remSec =
        cooling && activeCooldown
          ? Math.max(0, Math.ceil((activeCooldown.cooldownUntilMs - now) / 1000))
          : 0;
      return {
        keyIndex: idx + 1,
        prefix: `${k.slice(0, 4)}…`,
        status: cooling ? "cooldown" : "active",
        callsInSession: this.callCounts.get(k) ?? 0,
        lastErrorStatus: cooling ? activeCooldown?.lastErrorStatus : undefined,
        cooldownSecRemaining: remSec,
      };
    });
  }

  reset(): void {
    this.modelHealth.clear();
    this.keyDisabled.clear();
    this.callCounts.clear();
    this.rrCursor = 0;
  }
}

export const geminiKeyPool = new GeminiKeyPoolManager();

export function getGeminiKeyPoolStatus(raw: string, model?: string): KeyPoolStatusEntry[] {
  return geminiKeyPool.getStatusSnapshot(raw, model);
}

export function resetGeminiKeyPoolCooldowns(): void {
  geminiKeyPool.reset();
}
