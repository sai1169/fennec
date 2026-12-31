import { useState } from "react";
import { parseFirebaseConfigInput, encodeSyncSetupCode, type FirebaseWebConfig } from "@voicelog/core";
import { desktopBridge } from "../adapters/desktopBridge";
import { SquashToggle } from "./CraftMotion";
import { GoogleButton } from "./GoogleButton";

export interface AccountSettingsProps {
  isDesktop: boolean;
  config: FirebaseWebConfig | null;
  userEmail: string | null;
  meetingCount: number;
  syncing: boolean;
  syncError: string | null;
  lastSyncedAt?: number;
  audioUpload?: { pending: number; error: string | null };
  /** Undefined while unknown, or when the connected Firebase does not allow storing keys. */
  keysInAccount: boolean | undefined;
  onKeysInAccount: (on: boolean) => Promise<void>;
  onGoogleSignIn: () => Promise<void>;
  onEmailAuth: (email: string, password: string, mode: "signin" | "signup") => Promise<void>;
  onSignOut: () => Promise<void>;
  onSyncNow: () => Promise<unknown>;
  onConnect: (config: FirebaseWebConfig) => Promise<void>;
  onDisconnect: () => void;
}

const field =
  "w-full rounded-lg border border-[var(--hairline-strong)] bg-[#1B1A18] px-3 py-2 text-[13.5px] text-[var(--ink-primary)] placeholder-[var(--ink-muted)] outline-none focus:border-[var(--ink-secondary)]";
const button =
  "rounded-lg bg-white/[0.08] px-4 py-2 text-[13.5px] font-medium text-[var(--ink-primary)] hover:bg-white/[0.13] disabled:opacity-50";

export function AccountSettings(p: AccountSettingsProps) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [ownConfig, setOwnConfig] = useState("");

  const run = async (work: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    setNote(null);
    try {
      await work();
      if (done) setNote(done);
    } catch (err) {
      setNote(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const status = p.syncError
    ? p.syncError
    : p.audioUpload && p.audioUpload.pending > 0
      ? `Uploading audio, ${p.audioUpload.pending} parts left`
      : p.syncing
        ? "Syncing…"
        : `${p.meetingCount} meetings in sync${
            p.lastSyncedAt
              ? ` since ${new Date(p.lastSyncedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`
              : ""
          }`;

  return (
    <div>
      {p.userEmail ? (
        <div className="divide-y divide-[var(--hairline)]">
          <div className="flex items-center justify-between gap-4 pb-4">
            <div className="min-w-0">
              <div className="truncate text-[15px] text-[var(--ink-primary)]">{p.userEmail}</div>
              <div className={`mt-0.5 text-[13px] ${p.syncError ? "text-[var(--accent-record)]" : "text-[var(--ink-muted)]"}`}>{status}</div>
            </div>
            <button type="button" disabled={busy || p.syncing} onClick={() => void run(p.onSyncNow, "Everything is in sync.")} className={button}>
              Sync now
            </button>
          </div>
          {p.keysInAccount !== undefined && (
            <div className="flex items-center justify-between gap-6 py-4">
              <div>
                <div className="text-[14px] text-[var(--ink-primary)]">Keep my API keys in my account</div>
                <div className="mt-0.5 text-[12.5px] leading-snug text-[var(--ink-muted)]">
                  New devices have them right after signing in. Turning this off deletes them from the account, not from your devices.
                </div>
              </div>
              <SquashToggle checked={p.keysInAccount} onChange={(on) => void run(() => p.onKeysInAccount(on))} />
            </div>
          )}
          <div className="pt-4">
            <button type="button" disabled={busy} onClick={() => void run(p.onSignOut)} className="text-[13.5px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]">
              Sign out
            </button>
          </div>
        </div>
      ) : (
        <>
          <p className="mb-5 text-[14px] leading-relaxed text-[var(--ink-secondary)]">
            Sign in, and your keys, notes and meetings are on every device.
          </p>
          <GoogleButton busy={busy} onClick={() => void run(p.onGoogleSignIn)} />
        </>
      )}

      {note && (
        <p role="status" className="mt-4 text-[13px] leading-relaxed text-[var(--accent-brass)]">
          {note}
        </p>
      )}

      <details className="mt-8 border-t border-[var(--hairline)] pt-4">
        <summary className="cursor-pointer text-[13.5px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]">Use my own Firebase</summary>
        <div className="mt-4 space-y-3">
          <p className="text-[12.5px] leading-relaxed text-[var(--ink-muted)]">
            {p.config ? `Connected to ${p.config.projectId}. ` : ""}To use a project of your own, paste its web config, or a pair code from another device.
          </p>
          <textarea rows={3} value={ownConfig} onChange={(e) => setOwnConfig(e.target.value)} aria-label="Firebase config or pair code" placeholder="Web config or pair code" className={field} />
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy || !ownConfig.trim()}
              onClick={() => void run(() => p.onConnect(parseFirebaseConfigInput(ownConfig)), "Connected. Now sign in.")}
              className={button}
            >
              Connect
            </button>
            {p.config && (
              <>
                <button
                  type="button"
                  onClick={() =>
                    void run(async () => {
                      const code = encodeSyncSetupCode(p.config!);
                      if (p.isDesktop) await desktopBridge.writeClipboardText(code);
                      else await navigator.clipboard.writeText(code);
                    }, "Pair code copied.")
                  }
                  className={button}
                >
                  Copy pair code
                </button>
                <button type="button" onClick={() => void run(async () => p.onDisconnect(), "This device now keeps everything to itself.")} className={button}>
                  Disconnect
                </button>
              </>
            )}
          </div>
          {p.config && !p.userEmail && (
            <div className="space-y-2 pt-2">
              <input type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Email" aria-label="Email" className={field} />
              <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Password" aria-label="Password" className={field} />
              <div className="flex gap-2">
                <button type="button" disabled={busy || !email.trim() || password.length < 6} onClick={() => void run(() => p.onEmailAuth(email.trim(), password, "signin"))} className={button}>
                  Sign in
                </button>
                <button type="button" disabled={busy || !email.trim() || password.length < 6} onClick={() => void run(() => p.onEmailAuth(email.trim(), password, "signup"))} className={button}>
                  Create account
                </button>
              </div>
            </div>
          )}
        </div>
      </details>
    </div>
  );
}
