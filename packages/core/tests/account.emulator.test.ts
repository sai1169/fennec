// Runs against the Firestore emulator:
//   npx firebase-tools emulators:exec --only firestore "npx vitest run tests/account.emulator.test.ts"
import { deleteApp, initializeApp, type FirebaseApp } from "firebase/app";
import { connectFirestoreEmulator, doc, getDoc, getFirestore, setDoc, type Firestore } from "firebase/firestore";
import { afterEach, describe, expect, it } from "vitest";
import { AccountSync, mayUseProject, type AccountDevice, type AccountKeys } from "../src/index.js";
import type { ScratchpadNote } from "../src/types.js";

const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST ?? "").split(":");
const k = (n: string) => `AIza${n.repeat(35).slice(0, 35)}`;
let n = 0;
const apps: FirebaseApp[] = [];
const syncs: AccountSync[] = [];

function connect(uid: string): Firestore {
  const app = initializeApp({ projectId: "demo-fennec", apiKey: "x" }, `app-${n++}`);
  apps.push(app);
  const db = getFirestore(app);
  connectFirestoreEmulator(db, host, Number(port), { mockUserToken: { user_id: uid } });
  return db;
}

function device(uid: string, init: Partial<{ keys: AccountKeys; notes: ScratchpadNote[]; setup: string }> = {}) {
  const has = {
    keys: init.keys ?? { geminiApiKey: "", groqApiKey: "" },
    synced: null as AccountKeys | null,
    notes: init.notes ?? [],
    removed: {} as Record<string, number>,
    setup: init.setup ?? '{"scriptMode":"romanized"}',
    offered: null as string | null,
    status: undefined as boolean | undefined,
    problems: [] as string[],
  };
  const port_: AccountDevice = {
    // The app hands over its whole key settings, model names included
    getKeys: () => ({ ...has.keys, geminiModel: "gemini-x", groqModel: "whisper-x" }) as AccountKeys,
    setKeys: (v) => void (has.keys = v),
    getSyncedKeys: () => has.synced,
    setSyncedKeys: (_u, v) => void (has.synced = v),
    getNotes: () => has.notes,
    setNotes: (v) => void (has.notes = v),
    getRemovedNotes: () => has.removed,
    getSetup: () => has.setup,
    offerSetup: (v) => void (has.offered = v),
  };
  const sync = new AccountSync(connect(uid), uid, port_, (on) => (has.status = on), (t) => has.problems.push(t));
  syncs.push(sync);
  return { has, sync };
}
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 40));
  expect(ok()).toBe(true);
};

describe.skipIf(!host)("account on a real Firestore", () => {
  afterEach(async () => {
    syncs.splice(0).forEach((s) => s.stop());
    await Promise.all(apps.splice(0).map((a) => deleteApp(a)));
  });

  it("brings everything back after deleting the app", async () => {
    const uid = "alice";
    const mac = device(uid, {
      keys: { geminiApiKey: [k("a"), k("b")].join("\n"), groqApiKey: "gsk_1" },
      notes: [{ id: "n1", title: "Plan", content: "Ship Friday", createdAt: 1, updatedAt: 1 }],
      setup: '{"scriptMode":"native"}',
    });
    await mac.sync.ready();
    await until(() => mac.has.synced !== null);
    await new Promise((r) => setTimeout(r, 200));
    expect(mac.has.problems).toEqual([]);

    const phone = device(uid);
    await phone.sync.ready();
    expect(phone.has.keys.geminiApiKey.split("\n").sort()).toEqual([k("a"), k("b")]);
    expect(phone.has.keys.groqApiKey).toBe("gsk_1");
    expect(phone.has.notes.map((x) => x.content)).toEqual(["Ship Friday"]);
    expect(phone.has.offered).toBe('{"scriptMode":"native"}');

    // A key added on the phone reaches the Mac by itself, and a removed one disappears there
    phone.has.keys = { geminiApiKey: [k("b"), k("c")].join("\n"), groqApiKey: "gsk_1" };
    phone.sync.keysChanged();
    await until(() => mac.has.keys.geminiApiKey.split("\n").sort().join() === [k("b"), k("c")].join());

    // So does a deleted note
    phone.has.notes = [];
    phone.has.removed = { n1: 99 };
    phone.sync.notesChanged();
    await until(() => mac.has.notes.length === 0);
  });

  it("an empty device never empties the account", async () => {
    const mac = device("alice2" as string, { keys: { geminiApiKey: k("a"), groqApiKey: "" } });
    await mac.sync.ready();
    await until(() => mac.has.synced !== null);
    mac.has.keys = { geminiApiKey: "", groqApiKey: "" };
    mac.sync.keysChanged();
    expect(mac.has.keys.geminiApiKey).toBe(k("a"));
  });

  it("can stop keeping keys without touching the devices", async () => {
    const mac = device("alice3", { keys: { geminiApiKey: k("a"), groqApiKey: "" } });
    await mac.sync.ready();
    await until(() => mac.has.synced !== null);
    await mac.sync.setKeysOn(false);
    await until(() => mac.has.status === false);
    expect(mac.has.keys.geminiApiKey).toBe(k("a"));
    const phone = device("alice3");
    await phone.sync.ready();
    expect(phone.has.keys.geminiApiKey).toBe("");
  });

  it("keeps everyone else out", async () => {
    const mac = device("alice", {});
    await mac.sync.ready();
    const mallory = connect("alice4");
    await expect(getDoc(doc(mallory, "users/alice/private/keys"))).rejects.toMatchObject({ code: "permission-denied" });
    await expect(getDoc(doc(mallory, "users/alice/notes/n1"))).rejects.toMatchObject({ code: "permission-denied" });
    await expect(setDoc(doc(mallory, "users/alice/private/keys"), { geminiApiKey: "", groqApiKey: "", enabled: true, updatedAt: 1 })).rejects.toMatchObject({ code: "permission-denied" });
    await expect(setDoc(doc(mallory, "users/alice4/private/other"), { a: 1 })).rejects.toMatchObject({ code: "permission-denied" });
  });

  it("does not let an uninvited account store anything", async () => {
    const stranger = connect("stranger");
    expect(await mayUseProject(stranger, "stranger")).toBe(false);
    await expect(setDoc(doc(stranger, "users/stranger/private/keys"), { geminiApiKey: "", groqApiKey: "", enabled: true, updatedAt: 1 })).rejects.toMatchObject({ code: "permission-denied" });
    expect(await mayUseProject(connect("alice"), "alice")).toBe(true);
  });
});
