/**
 * Whether voice typing is on, on this computer. Kept apart from the settings, which are the same on all
 * devices of an account. The phone has Android's own switch for it instead.
 */
const OFF = "fennec_dictation_off";

export function isDictationOn(): boolean {
  return localStorage.getItem(OFF) !== "1";
}

export function setDictationOn(on: boolean): void {
  if (on) localStorage.removeItem(OFF);
  else localStorage.setItem(OFF, "1");
}
