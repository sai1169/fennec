/**
 * Formats and captures customizable dictation & recording shortcuts across macOS/Web.
 * Single keys (e.g. `Backquote` [₹ / ` below Esc], `RightOption`, `F5`) use native macOS CGEventTap
 * with Push-to-Talk (Hold) + Hands-Free (Double-Tap). Chord combos (containing `+`) toggle dictation.
 */

const WEB_CODE_TO_MAC_KEYCODE: Record<string, { code: number; label: string; isMod?: boolean }> = {
  Backquote: { code: 50, label: "₹ / ` (below Esc)" },
  IntlBackslash: { code: 10, label: "§ / ₹ (below Esc)" },
  AltRight: { code: 61, label: "Right ⌥ Option", isMod: true },
  AltLeft: { code: 58, label: "Left ⌥ Option", isMod: true },
  MetaRight: { code: 54, label: "Right ⌘ Command", isMod: true },
  MetaLeft: { code: 55, label: "Left ⌘ Command", isMod: true },
  ControlRight: { code: 62, label: "Right ⌃ Control", isMod: true },
  ControlLeft: { code: 59, label: "Left ⌃ Control", isMod: true },
  CapsLock: { code: 57, label: "Caps Lock", isMod: true },
  F1: { code: 122, label: "F1" },
  F2: { code: 120, label: "F2" },
  F3: { code: 99, label: "F3" },
  F4: { code: 118, label: "F4" },
  F5: { code: 96, label: "F5" },
  F6: { code: 97, label: "F6" },
  F7: { code: 98, label: "F7" },
  F8: { code: 100, label: "F8" },
  F9: { code: 101, label: "F9" },
  F10: { code: 109, label: "F10" },
  F11: { code: 103, label: "F11" },
  F12: { code: 111, label: "F12" },
  F13: { code: 105, label: "F13" },
  KeyA: { code: 0, label: "A" },
  KeyS: { code: 1, label: "S" },
  KeyD: { code: 2, label: "D" },
  KeyF: { code: 3, label: "F" },
  KeyH: { code: 4, label: "H" },
  KeyG: { code: 5, label: "G" },
  KeyZ: { code: 6, label: "Z" },
  KeyX: { code: 7, label: "X" },
  KeyC: { code: 8, label: "C" },
  KeyV: { code: 9, label: "V" },
  KeyB: { code: 11, label: "B" },
  KeyQ: { code: 12, label: "Q" },
  KeyW: { code: 13, label: "W" },
  KeyE: { code: 14, label: "E" },
  KeyR: { code: 15, label: "R" },
  KeyY: { code: 16, label: "Y" },
  KeyT: { code: 17, label: "T" },
  Digit1: { code: 18, label: "1" },
  Digit2: { code: 19, label: "2" },
  Digit3: { code: 20, label: "3" },
  Digit4: { code: 21, label: "4" },
  Digit6: { code: 22, label: "6" },
  Digit5: { code: 23, label: "5" },
  Equal: { code: 24, label: "=" },
  Digit9: { code: 25, label: "9" },
  Digit7: { code: 26, label: "7" },
  Minus: { code: 27, label: "-" },
  Digit8: { code: 28, label: "8" },
  Digit0: { code: 29, label: "0" },
  BracketRight: { code: 30, label: "]" },
  KeyO: { code: 31, label: "O" },
  KeyU: { code: 32, label: "U" },
  BracketLeft: { code: 33, label: "[" },
  KeyI: { code: 34, label: "I" },
  KeyP: { code: 35, label: "P" },
  KeyL: { code: 37, label: "L" },
  KeyJ: { code: 38, label: "J" },
  Quote: { code: 39, label: "'" },
  KeyK: { code: 40, label: "K" },
  Semicolon: { code: 41, label: ";" },
  Backslash: { code: 42, label: "\\" },
  Comma: { code: 43, label: "," },
  Slash: { code: 44, label: "/" },
  KeyN: { code: 45, label: "N" },
  KeyM: { code: 46, label: "M" },
  Period: { code: 47, label: "." },
  Tab: { code: 48, label: "Tab" },
  Space: { code: 49, label: "Space" },
};

export function isSingleKeyHoldTrigger(shortcut: string): boolean {
  const s = shortcut.trim();
  return Boolean(s) && !s.includes("+");
}

export function formatShortcutLabel(shortcut: string, compact = false): string {
  const isMac =
    typeof navigator === "undefined" ||
    /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
  const s = shortcut.trim();
  switch (s.toLowerCase()) {
    case "backquote":
    case "grave":
    case "`":
    case "₹":
      return compact ? (isMac ? "₹ / `" : "`") : isMac ? "Key below Esc (₹ / `)" : "Key below Esc (` / ~)";
    case "rightoption":
    case "rightalt":
      return compact ? (isMac ? "Right ⌥" : "Right Alt") : isMac ? "Right ⌥ Option" : "Right Alt";
    case "leftoption":
    case "leftalt":
      return compact ? (isMac ? "Left ⌥" : "Left Alt") : isMac ? "Left ⌥ Option" : "Left Alt";
    case "rightcommand":
    case "rightmeta":
      return compact ? (isMac ? "Right ⌘" : "Right Win") : isMac ? "Right ⌘ Command" : "Right Win";
    case "rightcontrol":
    case "rightctrl":
      return compact ? (isMac ? "Right ⌃" : "Right Ctrl") : isMac ? "Right ⌃ Control" : "Right Ctrl";
    case "leftcontrol":
    case "leftctrl":
      return compact ? (isMac ? "Left ⌃" : "Left Ctrl") : isMac ? "Left ⌃ Control" : "Left Ctrl";
    case "fn":
    case "globe":
      return compact ? "fn" : "fn (Globe)";
    case "capslock":
      return "Caps Lock";
    default:
      break;
  }

  if (s.startsWith("Key:")) {
    const num = Number(s.slice(4));
    const found = Object.values(WEB_CODE_TO_MAC_KEYCODE).find((v) => !v.isMod && v.code === num);
    return found ? `Key ${found.label}` : s;
  }
  if (s.startsWith("Mod:")) {
    const num = Number(s.slice(4));
    const found = Object.values(WEB_CODE_TO_MAC_KEYCODE).find((v) => v.isMod && v.code === num);
    return found ? found.label : s;
  }

  if (!isMac) {
    return s
      .replace(/CommandOrControl/gi, "Ctrl")
      .replace(/Control/gi, "Ctrl")
      .replace(/\+/g, "+");
  }

  return s
    .replace(/CommandOrControl/gi, "⌘")
    .replace(/Control/gi, "⌃")
    .replace(/Shift/gi, "⇧")
    .replace(/Alt/gi, "⌥")
    .replace(/\+/g, " ");
}

/**
 * Converts a live browser KeyboardEvent inside Settings' key binder into a valid trigger string.
 * Supports single keys (e.g. Backquote / RightOption / F5 / Key:<code>) AND chord combos (`⌘⇧D`).
 */
export function captureShortcutFromKeyEvent(
  e: KeyboardEvent,
  allowSingleKey: boolean
): string | null {
  if (e.key === "Escape") return null;

  const isOnlyModifier =
    e.code === "AltRight" ||
    e.code === "AltLeft" ||
    e.code === "MetaRight" ||
    e.code === "MetaLeft" ||
    e.code === "ControlRight" ||
    e.code === "ControlLeft" ||
    e.code === "CapsLock";

  if (isOnlyModifier) {
    if (!allowSingleKey) return null;
    if (e.code === "AltRight") return "RightOption";
    if (e.code === "AltLeft") return "LeftOption";
    if (e.code === "MetaRight") return "RightCommand";
    if (e.code === "MetaLeft") return "LeftCommand";
    if (e.code === "ControlRight") return "RightControl";
    if (e.code === "ControlLeft") return "LeftControl";
    if (e.code === "CapsLock") return "CapsLock";
    return null;
  }

  const hasMod = e.metaKey || e.ctrlKey || e.altKey || e.shiftKey;

  // Single unmodified key -> Hold + Double-Tap trigger!
  if (!hasMod && allowSingleKey) {
    if (e.code === "Backquote" || e.code === "IntlBackslash" || e.key === "`" || e.key === "₹") {
      return "Backquote";
    }
    if (/^F([1-9]|1[0-3])$/.test(e.code)) {
      return e.code;
    }
    const mapped = WEB_CODE_TO_MAC_KEYCODE[e.code];
    if (mapped) {
      return mapped.isMod ? `Mod:${mapped.code}` : `Key:${mapped.code}`;
    }
    return null;
  }

  // Chord combo (requires at least one non-Shift modifier)
  if (!(e.metaKey || e.ctrlKey || e.altKey)) {
    return null;
  }

  const parts: string[] = [];
  if (e.metaKey) parts.push("CommandOrControl");
  if (e.ctrlKey) parts.push("Control");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");

  let keyPart = "";
  if (e.code === "Space") keyPart = "Space";
  else if (e.code === "Backquote") keyPart = "Backquote";
  else if (e.code.startsWith("Key")) keyPart = e.code.slice(3).toUpperCase();
  else if (e.code.startsWith("Digit")) keyPart = e.code.slice(5);
  else if (/^F([1-9]|1[0-3])$/.test(e.code)) keyPart = e.code;
  else if (e.key.length === 1) keyPart = e.key.toUpperCase();

  if (!keyPart) return null;
  parts.push(keyPart);
  return parts.join("+");
}
