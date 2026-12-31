import { describe, expect, it } from "vitest";
import { applySetup, DEFAULT_USER_PREFERENCES, mergeKeys, mergeNotes, portableSetup, type AccountNote } from "../src/index.js";

const k = (n: string) => `AIza${n.repeat(35).slice(0, 35)}`;
const keys = (gemini: string[], groqApiKey = "") => ({ geminiApiKey: gemini.join("\n"), groqApiKey });
const note = (id: string, updatedAt: number, content = id) => ({ id, title: id, content, createdAt: 1, updatedAt });
const stored = (id: string, updatedAt: number, deleted = false): AccountNote => ({ ...note(id, updatedAt, `cloud ${id}`), deleted });

describe("keys in the account", () => {
  it("gives a new device every key", () => {
    expect(mergeKeys(keys([]), keys([k("a"), k("b")], "gsk_1"), null)).toEqual(keys([k("a"), k("b")], "gsk_1"));
  });
  it("loses nothing when two devices with different keys meet", () => {
    expect(mergeKeys(keys([k("a")]), keys([k("b")]), null).geminiApiKey.split("\n").sort()).toEqual([k("a"), k("b")]);
  });
  it("carries over keys added and removed on either side", () => {
    const base = keys([k("a"), k("b")], "gsk_1");
    const merged = mergeKeys(keys([k("a"), k("b"), k("c")], "gsk_1"), keys([k("b")], "gsk_2"), base);
    expect(merged.geminiApiKey.split("\n").sort()).toEqual([k("b"), k("c")]);
    expect(merged.groqApiKey).toBe("gsk_2");
  });
  it("does not rewrite keys that are already the same", () => {
    const mine = { geminiApiKey: `my keys: ${k("b")}, ${k("a")}`, groqApiKey: "" };
    expect(mergeKeys(mine, keys([k("a"), k("b")]), null)).toEqual(mine);
  });
});

describe("notes in the account", () => {
  it("brings notes back, keeps the newest text and passes on deletions", () => {
    const { notes, upload } = mergeNotes(
      [note("old", 1), note("newer", 9), note("gone", 2)],
      { removed: 8 },
      [stored("old", 5), stored("newer", 3), stored("gone", 6, true), stored("removed", 4), stored("fresh", 1)]
    );
    expect(notes.map((n) => [n.id, n.content]).sort()).toEqual([["fresh", "cloud fresh"], ["newer", "newer"], ["old", "cloud old"]]);
    expect(upload.map((n) => [n.id, n.deleted]).sort()).toEqual([["newer", false], ["removed", true]]);
  });
});

describe("setup in the account", () => {
  it("restores what suits every device and ignores damaged data", () => {
    const mine = { ...DEFAULT_USER_PREFERENCES, dictationShortcut: "F5", scriptMode: "native" as const, customVocabulary: ["Fennec"] };
    const fresh = applySetup(DEFAULT_USER_PREFERENCES, portableSetup(mine));
    expect(fresh.scriptMode).toBe("native");
    expect(fresh.customVocabulary).toEqual(["Fennec"]);
    expect(fresh.dictationShortcut).toBe(DEFAULT_USER_PREFERENCES.dictationShortcut);
    expect(applySetup(DEFAULT_USER_PREFERENCES, "{oops")).toBe(DEFAULT_USER_PREFERENCES);
    expect(applySetup(DEFAULT_USER_PREFERENCES, '{"customVocabulary":7}').customVocabulary).toEqual([]);
  });
});
