import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(fileURLToPath(new URL(`../../../${p}`, import.meta.url)), "utf8");
const java = "apps/mobile/android/app/src/main/java/com/voicelog/mobile/";

/** The phone app is Java and its screens are TypeScript, so nothing else checks that they agree. */
describe("phone app and screens agree", () => {
  it("implements every plugin method the screens call", () => {
    expect(existsSync(fileURLToPath(new URL(`../../../${java}`, import.meta.url)))).toBe(true);
    const plugin = read(`${java}VoiceLogAudioPlugin.java`);
    const called = new Set(
      [...read("apps/web/src/adapters/mobileBridge.ts").matchAll(/(?:plugin|getNativePlugin\(\)\??)\??\.(\w+)\(/g)].map(
        (m) => m[1]
      )
    );
    called.delete("addListener");
    expect(called.size).toBeGreaterThan(8);
    for (const name of called) {
      expect(plugin, name).toMatch(new RegExp(`@PluginMethod[^;{]*public void ${name}\\(PluginCall`));
    }
  });

  it("removes a finished part only after the app confirms it was saved", () => {
    const db = read(`${java}VoiceLogQueueDb.java`);
    const list = db.slice(db.indexOf("JSArray listCompletedResults("), db.indexOf("void ackCompletedResult("));
    expect(list).not.toMatch(/\.delete\(/);
    const app = read("apps/web/src/App.tsx");
    expect(app.indexOf("await ingestOne(item)")).toBeGreaterThan(0);
    expect(app.indexOf("await ingestOne(item)")).toBeLessThan(app.indexOf("ackCompletedResult(item.chunkId)"));
  });
});
