import { uint8ArrayToBase64 } from "@voicelog/core";
import { desktopBridge } from "./desktopBridge";
import { mobileBridge } from "./mobileBridge";
import { isTauriDesktop } from "./platform";

/**
 * Turns a .wav part into .m4a, about a tenth of the size, so a full day of meetings uploads quickly
 * and fits in free cloud storage. Returns the audio unchanged where that is not possible.
 */
export async function compactAudio<T extends { mimeType: string; audioBytes: Uint8Array }>(part: T): Promise<T> {
  if (!/wav/i.test(part.mimeType)) return part;
  try {
    let packed: Uint8Array | null = null;
    if (isTauriDesktop()) packed = await desktopBridge.compressAudio(part.audioBytes);
    else if (mobileBridge.isAvailable()) {
      const base64 = await mobileBridge.compressAudio(uint8ArrayToBase64(part.audioBytes));
      packed = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    }
    if (packed && packed.byteLength > 256 && packed.byteLength < part.audioBytes.byteLength) {
      return { ...part, mimeType: "audio/mp4", audioBytes: packed };
    }
  } catch {
    // Larger audio is still better than none
  }
  return part;
}
