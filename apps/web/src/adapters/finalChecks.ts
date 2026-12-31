/** Which finished meetings still need their final transcript, kept so a busy Google or a closed app only delays it. */

const WAITING = "fennec_final_checks_v1";
const EDITED = "fennec_edited_lines_v1";
/** Google's free models are often overloaded for a while, so later tries wait longer. */
const RETRY_MINUTES = [2, 5, 15, 30, 60, 120, 240];
const GIVE_UP_AFTER_MS = 3 * 24 * 60 * 60_000;

export interface WaitingCheck {
  tries: number;
  nextAt: number;
  addedAt: number;
}

function read<T>(key: string, fallback: T): T {
  try {
    return (JSON.parse(localStorage.getItem(key) ?? "null") as T | null) ?? fallback;
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage is full: the check can still be started by hand
  }
}

export function checkLater(sessionId: string): void {
  const all = read<Record<string, WaitingCheck>>(WAITING, {});
  const old = all[sessionId];
  const tries = (old?.tries ?? 0) + 1;
  const addedAt = old?.addedAt ?? Date.now();
  if (Date.now() - addedAt > GIVE_UP_AFTER_MS) delete all[sessionId];
  else {
    const minutes = RETRY_MINUTES[Math.min(tries, RETRY_MINUTES.length) - 1];
    all[sessionId] = { tries, addedAt, nextAt: Date.now() + minutes * 60_000 };
  }
  write(WAITING, all);
}

/** Comes back to this meeting later unless `checkDone` is called, for example if the app is closed. */
export function checkStarted(sessionId: string): void {
  const all = read<Record<string, WaitingCheck>>(WAITING, {});
  const old = all[sessionId];
  all[sessionId] = { tries: old?.tries ?? 0, addedAt: old?.addedAt ?? Date.now(), nextAt: Date.now() + 5 * 60_000 };
  write(WAITING, all);
}

export function checkDone(sessionId: string): void {
  const all = read<Record<string, WaitingCheck>>(WAITING, {});
  if (!all[sessionId]) return;
  delete all[sessionId];
  write(WAITING, all);
}

/** The next meeting whose waiting time is over. */
export function nextCheckDue(): string | null {
  const due = Object.entries(read<Record<string, WaitingCheck>>(WAITING, {})).filter(([, c]) => c.nextAt <= Date.now());
  return due.sort((a, b) => a[1].nextAt - b[1].nextAt)[0]?.[0] ?? null;
}

/** Lines the user corrected by hand. The final transcript uses these words. */
export function rememberEditedLine(id: string): void {
  write(EDITED, [...new Set([...read<string[]>(EDITED, []), id])].slice(-2000));
}

export function editedLines(): Set<string> {
  return new Set(read<string[]>(EDITED, []));
}
