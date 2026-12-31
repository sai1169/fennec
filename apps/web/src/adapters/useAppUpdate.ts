import { useCallback, useEffect, useRef, useState } from "react";
import { desktopBridge } from "./desktopBridge";
import { mobileBridge } from "./mobileBridge";
import { isTauriDesktop } from "./platform";

export const APP_VERSION: string = __APP_VERSION__;
const SEEN_VERSION = "fennec_version_v1";
const FIRST_CHECK_MS = 15_000;
const CHECK_EVERY_MS = 2 * 60 * 60_000;
/** Nobody has touched the computer for this long, so a quick restart disturbs no one. */
const AWAY_SECONDS = 180;

export interface AppUpdate {
  /** A newer version that is downloaded and ready, or null. */
  ready: string | null;
  installing: boolean;
  install: () => Promise<void>;
  /** Looks right now. Returns what to tell the user. */
  check: () => Promise<string>;
}

async function findUpdate(): Promise<string | null> {
  if (isTauriDesktop()) return desktopBridge.checkUpdate();
  if (mobileBridge.isAvailable()) return mobileBridge.checkUpdate();
  if (location.hostname === "localhost") return null;
  const feed = (await (await fetch("/updates.json", { cache: "no-store" })).json()) as { version?: string };
  return feed.version && feed.version !== APP_VERSION ? feed.version : null;
}

/** `busy`: recording, talking or still writing, when the app must not restart. */
export function useAppUpdate(busy: boolean, say: (text: string) => void): AppUpdate {
  const [ready, setReady] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    const before = localStorage.getItem(SEEN_VERSION);
    localStorage.setItem(SEEN_VERSION, APP_VERSION);
    if (before && before !== APP_VERSION) say(`Fennec was updated to ${APP_VERSION}`);
  }, [say]);

  const look = useCallback(async () => {
    const version = await findUpdate();
    setReady(version);
    return version;
  }, []);

  useEffect(() => {
    // Failing quietly is right here: being offline is normal, and it is tried again
    const quietly = () => void look().catch(() => {});
    const first = window.setTimeout(quietly, FIRST_CHECK_MS);
    const again = window.setInterval(quietly, CHECK_EVERY_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(again);
    };
  }, [look]);

  const install = useCallback(async () => {
    if (busyRef.current) {
      say("Fennec will update when this recording is done.");
      return;
    }
    setInstalling(true);
    try {
      if (isTauriDesktop()) await desktopBridge.installUpdate();
      else if (mobileBridge.isAvailable()) {
        if ((await mobileBridge.installUpdate()).needsPermission) {
          say("Allow Fennec to install updates, then tap Update again.");
        }
      } else location.reload();
    } catch (err) {
      say(`Could not update: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setInstalling(false);
    }
  }, [say]);

  // Computers update by themselves while nobody is there. Phones do it at night (see UpdateJob).
  useEffect(() => {
    if (!ready || !isTauriDesktop()) return;
    const timer = window.setInterval(async () => {
      if (busyRef.current) return;
      const away = await desktopBridge.idleSeconds().catch(() => 0);
      if (away >= AWAY_SECONDS && !busyRef.current) void install();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [ready, install]);

  const check = useCallback(async () => {
    try {
      const version = await look();
      return version ? `Version ${version} is ready.` : "You have the newest version.";
    } catch (err) {
      return `Could not check: ${err instanceof Error ? err.message : String(err)}`;
    }
  }, [look]);

  return { ready, installing, install, check };
}
