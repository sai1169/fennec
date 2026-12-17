import type { DevicePlatform } from "@voicelog/core";

export function isTauriDesktop(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function detectDevicePlatform(): DevicePlatform {
  if (typeof navigator === "undefined") return "web";
  const ua = navigator.userAgent.toLowerCase();

  if (isTauriDesktop()) {
    if (ua.includes("win")) return "windows";
    return "macos";
  }

  if (ua.includes("android")) return "android";
  return "web";
}
