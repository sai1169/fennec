import { uint8ArrayToBase64 } from "@voicelog/core";
import { desktopBridge } from "./desktopBridge";
import { mobileBridge } from "./mobileBridge";
import { isTauriDesktop } from "./platform";

const PART_BYTES = 4 * 1024 * 1024;
const MOBILE_PART_BYTES = 1024 * 1024 - (1024 * 1024) % 3;

export interface SavedFile {
  /** Where the file went, in words the user understands. */
  where: string;
  /** Final file name, when the app changed it (a long .wav becomes a compact .m4a). */
  name?: string;
  /** Full path on desktop, used by "Show in folder". */
  path?: string;
}

export function fileSlug(title: string, fallback: string): string {
  const slug = title
    .normalize("NFC")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
  return slug || fallback;
}

/** Saves a file to the user's Downloads. `<a download>` does nothing inside the native apps. */
export async function saveFile(
  name: string,
  blob: Blob,
  onProgress?: (fraction: number) => void
): Promise<SavedFile> {
  if (isTauriDesktop()) {
    let path: string | undefined;
    for (let at = 0; at === 0 || at < blob.size; at += PART_BYTES) {
      const bytes = new Uint8Array(await blob.slice(at, at + PART_BYTES).arrayBuffer());
      path = await desktopBridge.saveDownloadPart(name, bytes, path);
      onProgress?.(Math.min(1, (at + PART_BYTES) / Math.max(1, blob.size)));
    }
    // A long WAV is huge, so the Mac app swaps it for a compact .m4a of the same recording.
    if (path?.endsWith(".wav")) path = await desktopBridge.compressDownload(path).catch(() => path);
    return { where: "Downloads", path };
  }
  if (mobileBridge.isAvailable()) {
    let id: string | undefined;
    let savedName = name;
    for (let at = 0; at === 0 || at < blob.size; at += MOBILE_PART_BYTES) {
      const bytes = new Uint8Array(await blob.slice(at, at + MOBILE_PART_BYTES).arrayBuffer());
      const last = at + MOBILE_PART_BYTES >= blob.size;
      const saved = await mobileBridge.saveDownloadPart({
        name,
        mimeType: blob.type || "application/octet-stream",
        base64: uint8ArrayToBase64(bytes),
        id,
        last,
      });
      id = saved.id;
      savedName = saved.name;
      onProgress?.(Math.min(1, (at + MOBILE_PART_BYTES) / Math.max(1, blob.size)));
    }
    return { where: "Downloads", name: savedName };
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Large files can take a while to start, so keep the URL alive for a minute.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return { where: "Downloads" };
}
