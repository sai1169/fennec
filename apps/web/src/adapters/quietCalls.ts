/**
 * Calls the user does not want to be asked about. Call apps switch the microphone off and on during
 * one call, and each time looks like a new call, so a closed question would keep coming back.
 */
const KEY = "fennec_quiet_calls_v1";
const ONE_CALL_MS = 3 * 60 * 60_000;
/** A pause this long after a call has ended means the next one is a new call. */
const NEW_CALL_AFTER_MS = 2 * 60_000;

function read(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, number>;
  } catch {
    return {};
  }
}

function set(app: string, until: number): void {
  const now = Date.now();
  const all = Object.fromEntries(Object.entries({ ...read(), [app]: until }).filter(([, t]) => t > now));
  localStorage.setItem(KEY, JSON.stringify(all));
}

/** The user closed the question, in the floating bar or on the home page. */
export function quietCall(app: string): void {
  set(app, Date.now() + ONE_CALL_MS);
}

export function isQuiet(app: string): boolean {
  return (read()[app] ?? 0) > Date.now();
}

export function callEnded(app: string | undefined): void {
  if (app && isQuiet(app)) set(app, Date.now() + NEW_CALL_AFTER_MS);
}

/** Tells one window that the question was closed in the other. */
export function onQuietCall(cb: () => void): () => void {
  const listener = (e: StorageEvent) => {
    if (e.key === KEY) cb();
  };
  window.addEventListener("storage", listener);
  return () => window.removeEventListener("storage", listener);
}
