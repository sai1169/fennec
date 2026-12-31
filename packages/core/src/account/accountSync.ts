import {
  collection,
  doc,
  limit,
  onSnapshot,
  getDocsFromServer,
  query,
  setDoc,
  type Firestore,
} from "firebase/firestore";
import type { ScratchpadNote } from "../types.js";
import { hasAnyKey, mergeKeys, mergeNotes, sameKeys, type AccountKeys, type AccountNote } from "./merge.js";

const NO_KEYS: AccountKeys = { geminiApiKey: "", groqApiKey: "" };

/** Only the keys themselves: the app's own object also holds model names. */
const onlyKeys = (k: AccountKeys): AccountKeys => ({ geminiApiKey: k.geminiApiKey, groqApiKey: k.groqApiKey });

/** What this device has. Kept by the app, so the account never needs to know how it is stored. */
export interface AccountDevice {
  getKeys(): AccountKeys;
  setKeys(keys: AccountKeys): void;
  /** Keys as they were after the last sync with this account, or null before the first one. */
  getSyncedKeys(uid: string): AccountKeys | null;
  setSyncedKeys(uid: string, keys: AccountKeys): void;
  getNotes(): ScratchpadNote[];
  setNotes(notes: ScratchpadNote[]): void;
  getRemovedNotes(): Record<string, number>;
  getSetup(): string;
  /** Called once with the setup saved in the account, if there is one. */
  offerSetup(saved: string): void;
}

/**
 * Keeps API keys, notes and setup in the signed-in user's own account, so a new device has everything
 * after signing in. Only answers that come from the server count: an empty local cache must never look
 * like an empty account.
 */
export class AccountSync {
  private stops: Array<() => void> = [];
  private cloudKeys: AccountKeys | null = null;
  private keysReady = false;
  private keysOn = true;
  private cloudNotes: AccountNote[] | null = null;
  private cloudSetup: string | null = null;
  private setupReady = false;
  private firstLoad: Promise<void>;
  private loaded!: () => void;

  constructor(
    private readonly db: Firestore,
    private readonly uid: string,
    private readonly device: AccountDevice,
    /** Whether keys are kept in the account. Undefined while unknown or when the project does not allow it. */
    private readonly onKeysStatus: (on: boolean | undefined) => void = () => {},
    private readonly onProblem: (text: string) => void = () => {}
  ) {
    this.firstLoad = new Promise((resolve) => (this.loaded = resolve));
    const waiting = new Set(["keys", "notes", "setup"]);
    const done = (what: string) => {
      waiting.delete(what);
      if (waiting.size === 0) this.loaded();
    };

    const listen = { includeMetadataChanges: true };
    this.stops.push(
      onSnapshot(
        this.keysDoc(),
        listen,
        (snap) => {
          if (snap.metadata.fromCache || snap.metadata.hasPendingWrites) return;
          const d = snap.data();
          this.keysOn = d?.enabled !== false;
          this.cloudKeys = d ? { geminiApiKey: String(d.geminiApiKey ?? ""), groqApiKey: String(d.groqApiKey ?? "") } : null;
          this.keysReady = true;
          this.onKeysStatus(this.keysOn);
          this.syncKeys();
          done("keys");
        },
        () => {
          this.onKeysStatus(undefined);
          done("keys");
        }
      ),
      onSnapshot(
        this.setupDoc(),
        listen,
        (snap) => {
          if (snap.metadata.fromCache || snap.metadata.hasPendingWrites) return;
          const first = !this.setupReady;
          this.cloudSetup = snap.exists() ? String(snap.data().data ?? "") : null;
          this.setupReady = true;
          if (first && this.cloudSetup) this.device.offerSetup(this.cloudSetup);
          if (first && this.cloudSetup === null) this.setupChanged();
          done("setup");
        },
        () => done("setup")
      ),
      onSnapshot(
        collection(this.db, "users", this.uid, "notes"),
        listen,
        (snap) => {
          if (snap.metadata.fromCache || snap.metadata.hasPendingWrites) return;
          this.cloudNotes = snap.docs.map((d) => d.data() as AccountNote);
          this.notesChanged();
          done("notes");
        },
        () => done("notes")
      )
    );
  }

  /** Resolves when everything in the account has arrived, or after `maxMs`. */
  ready(maxMs = 8_000): Promise<void> {
    return Promise.race([this.firstLoad, new Promise<void>((r) => setTimeout(r, maxMs))]);
  }

  /** Call after the keys on this device changed. */
  keysChanged(): void {
    if (this.keysReady) this.syncKeys();
  }

  /** Keeps keys in the account, or removes them from it. Devices keep the keys they have. */
  async setKeysOn(on: boolean): Promise<void> {
    this.keysOn = on;
    const keys = on ? onlyKeys(this.device.getKeys()) : NO_KEYS;
    await setDoc(this.keysDoc(), { ...keys, enabled: on, updatedAt: Date.now() });
    this.device.setSyncedKeys(this.uid, keys);
  }

  notesChanged(): void {
    if (!this.cloudNotes) return;
    const before = this.device.getNotes();
    const { notes, upload } = mergeNotes(before, this.device.getRemovedNotes(), this.cloudNotes);
    if (JSON.stringify(notes) !== JSON.stringify(before)) this.device.setNotes(notes);
    for (const n of upload) {
      const clean = { ...n, title: n.title.slice(0, 300), content: n.content.slice(0, 200_000) };
      void setDoc(doc(this.db, "users", this.uid, "notes", n.id), clean).catch((err) => this.failed("A note could not be saved to your account", err));
    }
  }

  setupChanged(): void {
    if (!this.setupReady) return;
    const data = this.device.getSetup();
    if (data === this.cloudSetup || data.length > 200_000) return;
    this.cloudSetup = data;
    void setDoc(this.setupDoc(), { data, updatedAt: Date.now() }).catch((err) =>
      this.failed("Your settings could not be saved to your account", err)
    );
  }

  stop(): void {
    for (const s of this.stops) s();
    this.stops = [];
    this.loaded();
  }

  private syncKeys(): void {
    if (!this.keysOn) return;
    const local = onlyKeys(this.device.getKeys());
    // An empty side may be a reinstall or lost data, so it never deletes keys from the other side
    const bothHaveKeys = hasAnyKey(local) && this.cloudKeys !== null && hasAnyKey(this.cloudKeys);
    const base = bothHaveKeys ? this.device.getSyncedKeys(this.uid) : null;
    const merged = this.cloudKeys ? mergeKeys(local, this.cloudKeys, base) : local;
    if (!sameKeys(merged, local)) this.device.setKeys(merged);
    if (!this.cloudKeys ? hasAnyKey(merged) : !sameKeys(merged, this.cloudKeys)) {
      this.cloudKeys = merged;
      setDoc(this.keysDoc(), { ...merged, enabled: true, updatedAt: Date.now() })
        .then(() => this.device.setSyncedKeys(this.uid, merged))
        .catch((err) => this.failed("Your API keys could not be saved to your account", err));
    } else if (this.cloudKeys) {
      this.device.setSyncedKeys(this.uid, merged);
    }
  }

  private failed(what: string, err: unknown): void {
    this.onProblem(`${what}: ${err instanceof Error ? err.message : String(err)}`);
  }

  private keysDoc() {
    return doc(this.db, "users", this.uid, "private", "keys");
  }
  private setupDoc() {
    return doc(this.db, "users", this.uid, "private", "setup");
  }
}

/** False if this project does not let the signed-in user store anything. */
export async function mayUseProject(db: Firestore, uid: string): Promise<boolean> {
  try {
    await getDocsFromServer(query(collection(db, "users", uid, "sessions"), limit(1)));
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === "permission-denied") return false;
    throw err;
  }
}
