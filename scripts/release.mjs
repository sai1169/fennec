// Tests, builds, signs and publishes Fennec for every platform. Installed apps then update themselves.
//
//   npm run release -- patch "What changed"       0.2.0 -> 0.2.1 (also: minor, major, or a number)
//   npm run release -- same "What changed"        builds the current version again
//   ... --no-publish                              stops before anything goes online
//
// Needs the private signing folder ~/.fennec-signing. Back it up: without it, installed apps refuse
// every future update.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const signing = join(homedir(), ".fennec-signing");
const site = "https://fennec-beta-sync-1213.web.app";
const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const publish = !process.argv.includes("--no-publish");
const logs = mkdtempSync(join(tmpdir(), "fennec-release-"));

const env = {
  ...process.env,
  PATH: ["/opt/homebrew/opt/llvm/bin", join(homedir(), ".cargo/bin"), "/opt/homebrew/bin", process.env.PATH].join(":"),
  LANG: "en_US.UTF-8",
  LC_ALL: "en_US.UTF-8", // makensis crashes without it
  JAVA_HOME: process.env.FENNEC_JAVA_HOME ?? "/Library/Java/JavaVirtualMachines/jdk-21.jdk/Contents/Home",
  ANDROID_HOME: process.env.ANDROID_HOME ?? join(homedir(), "Library/Android/sdk"),
  JAVA_TOOL_OPTIONS: "-Djava.net.preferIPv4Stack=true",
};

function run(step, cmd, cmdArgs, { cwd = ".", extra = {}, quiet = true } = {}) {
  process.stdout.write(`${step}… `);
  const started = Date.now();
  const res = spawnSync(cmd, cmdArgs, { cwd: join(root, cwd), env: { ...env, ...extra }, encoding: "utf8", maxBuffer: 1 << 28 });
  const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
  writeFileSync(join(logs, `${step.replace(/\W+/g, "-")}.log`), out);
  if (res.status !== 0) {
    console.log("FAILED\n" + out.trim().split("\n").slice(-30).join("\n"));
    console.log(`\nNothing was published. Logs: ${logs}`);
    process.exit(1);
  }
  console.log(`ok (${Math.round((Date.now() - started) / 1000)} s)`);
  if (!quiet) console.log(out.trim());
  return res.stdout;
}

// ---- version
const pkgFile = join(root, "package.json");
const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
const [major, minor, patch] = pkg.version.split(".").map(Number);
const bump = args[0] ?? "patch";
const version =
  { same: pkg.version, patch: `${major}.${minor}.${patch + 1}`, minor: `${major}.${minor + 1}.0`, major: `${major + 1}.0.0` }[bump] ?? bump;
if (!/^\d+\.\d{1,3}\.\d{1,3}$/.test(version)) throw new Error(`"${bump}" is not a version.`);
for (const f of ["fennec.keychain-db", "password.txt", "update.key", "update.key.pub"]) {
  if (!existsSync(join(signing, f))) throw new Error(`Missing ${f} in ~/.fennec-signing.`);
}
const conf = JSON.parse(readFileSync(join(root, "apps/desktop/src-tauri/tauri.conf.json"), "utf8"));
if (conf.plugins.updater.pubkey !== readFileSync(join(signing, "update.key.pub"), "utf8").trim()) {
  throw new Error("The update key does not match the one built into the app.");
}
const repo = "sai1169/fennec";
const tag = `v${version}`;
if (publish) {
  run("GitHub sign-in", "gh", ["auth", "status"]);
  if (spawnSync("gh", ["release", "view", tag, "-R", repo], { env }).status === 0) {
    throw new Error(`${version} is already published. Use "patch" for a new version.`);
  }
}
if (version !== pkg.version) writeFileSync(pkgFile, readFileSync(pkgFile, "utf8").replace(`"version": "${pkg.version}"`, `"version": "${version}"`));
console.log(`Fennec ${version}`);

// ---- tests
run("Types", "npm", ["run", "typecheck"]);
run("Core tests", "npm", ["test"]);
const emu = mkdtempSync(join(tmpdir(), "fennec-emulator-"));
const rules = readFileSync(join(root, "firebase/firestore.rules"), "utf8");
writeFileSync(
  join(emu, "firestore.rules"),
  rules.replace(/function isMember\(\) \{\s*return true;\s*\}/, 'function isMember() { return request.auth.uid in ["alice", "alice2", "alice3", "alice4"]; }')
);
writeFileSync(join(emu, "firebase.json"), JSON.stringify({ firestore: { rules: "firestore.rules" }, emulators: { firestore: { port: 8085 }, ui: { enabled: false } } }));
run("Account tests", "npx", [
  "-y", "firebase-tools@13", "--config", join(emu, "firebase.json"), "emulators:exec", "--only", "firestore", "--project", "demo-fennec",
  `cd '${join(root, "packages/core")}' && npx vitest run tests/account.emulator.test.ts`,
], { extra: { PATH: `${env.JAVA_HOME}/bin:${env.PATH}` } });
rmSync(emu, { recursive: true });
run("Mac tests", "cargo", ["test", "--lib", "--", "--test-threads=1"], { cwd: "apps/desktop/src-tauri" });

// ---- builds, one after another: they share the web files
const tauri = join(root, "node_modules/.bin/tauri");
const noHome = { CARGO_ENCODED_RUSTFLAGS: `--remap-path-prefix=${homedir()}=/build` };
run("Web app", "npm", ["run", "build:web"]);
run("Phone files", "npx", ["cap", "sync", "android"], { cwd: "apps/mobile" });
run("Phone app", "./gradlew", [":app:testDebugUnitTest", ":app:assembleRelease", "-q", "--console=plain"], { cwd: "apps/mobile/android" });
run("Phone build tools", "./gradlew", ["--stop"], { cwd: "apps/mobile/android" });
run("Mac app", tauri, ["build", "--bundles", "app"], { cwd: "apps/desktop", extra: noHome });
run("Windows app", tauri, [
  "build", "--runner", "cargo-xwin", "--target", "x86_64-pc-windows-msvc", "--config", "src-tauri/tauri.windows.conf.json",
], { cwd: "apps/desktop", extra: noHome });

// ---- signing
const target = join(root, "apps/desktop/src-tauri/target");
const app = join(target, "release/bundle/macos/Fennec.app");
const exe = join(target, `x86_64-pc-windows-msvc/release/bundle/nsis/Fennec_${version}_x64-setup.exe`);
const apk = join(root, "apps/mobile/android/app/build/outputs/apk/release/app-release.apk");
const aapt = join(env.ANDROID_HOME, "build-tools", readdirSync(join(env.ANDROID_HOME, "build-tools")).sort().at(-1), "aapt2");
if (/application-debuggable/.test(run("Check phone app", aapt, ["dump", "badging", apk]))) throw new Error("The phone app is a debug build.");
const password = readFileSync(join(signing, "password.txt"), "utf8").trim();
const keychain = join(signing, "fennec.keychain-db");
run("Unlock signing key", "security", ["unlock-keychain", "-p", password, keychain]);
// The same certificate every time is what lets macOS keep Fennec's permissions after an update
run("Sign Mac app", "codesign", ["--force", "--deep", "--keychain", keychain, "-s", "Fennec Signing", "--identifier", "com.voicelog.desktop", app]);
run("Check Mac signature", "codesign", ["--verify", "--deep", "--strict", app]);

const pub = join(root, "firebase/public");
const updates = join(pub, "updates");
rmSync(updates, { recursive: true, force: true });
mkdirSync(updates, { recursive: true });
const macFile = `Fennec-${version}-mac.app.tar.gz`;
// The free Firebase plan does not host .exe and .apk files, so they travel zipped
const winFile = `Fennec-${version}-setup.nsis.zip`;
const apkFile = `Fennec-${version}-android.zip`;
run("Pack Mac update", "tar", ["-czf", join(updates, macFile), "-C", join(app, ".."), "Fennec.app"], { extra: { COPYFILE_DISABLE: "1" } });
run("Pack Windows update", "zip", ["-jqX", join(updates, winFile), exe]);
run("Pack phone update", "zip", ["-jqX", join(updates, apkFile), apk]);
const signatureOf = (file) => {
  run(`Sign ${file}`, tauri, ["signer", "sign", "-f", join(signing, "update.key"), join(updates, file)], {
    extra: { TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password },
  });
  const sig = readFileSync(join(updates, `${file}.sig`), "utf8");
  rmSync(join(updates, `${file}.sig`));
  return sig;
};
writeFileSync(
  join(pub, "updates.json"),
  JSON.stringify({
    version,
    notes: args[1] ?? "",
    pub_date: new Date().toISOString(),
    platforms: {
      "darwin-aarch64": { signature: signatureOf(macFile), url: `${site}/updates/${macFile}` },
      "windows-x86_64": { signature: signatureOf(winFile), url: `${site}/updates/${winFile}` },
    },
    android: {
      versionCode: version.split(".").reduce((code, n) => code * 1000 + Number(n), 0),
      url: `${site}/updates/${apkFile}`,
      sha256: createHash("sha256").update(readFileSync(join(updates, apkFile))).digest("hex"),
    },
  })
);

// ---- downloads for new users
const releases = join(root, "releases");
const stage = mkdtempSync(join(tmpdir(), "fennec-dmg-"));
run("Copy Mac app", "ditto", [app, join(stage, "Fennec.app")]);
symlinkSync("/Applications", join(stage, "Applications"));
run("Mac disk image", "hdiutil", ["create", "-volname", "Fennec", "-srcfolder", stage, "-ov", "-format", "UDZO", join(releases, "Fennec-macOS.dmg")]);
rmSync(stage, { recursive: true });
cpSync(apk, join(releases, "Fennec-Android.apk"));
cpSync(exe, join(releases, "Fennec-Windows-Setup.exe"));
for (const [zip, file] of [["macOS", "macOS.dmg"], ["Android", "Android.apk"], ["Windows-Setup", "Windows-Setup.exe"]]) {
  const out = join(pub, "downloads", `Fennec-${zip}.zip`);
  rmSync(out, { force: true });
  run(`Zip ${file}`, "zip", ["-qX", out, `Fennec-${file}`], { cwd: "releases" });
}
for (const f of readdirSync(join(pub, "assets"))) rmSync(join(pub, "assets", f));
cpSync(join(root, "apps/web/dist"), pub, { recursive: true });
run("Privacy check", "python3", ["-I", "scripts/audit.py", app, "releases", "firebase/public"]);

// macOS opens whichever copy of an app it finds, and this one would never be the installed one
const lsregister = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
spawnSync(lsregister, ["-u", app]);
rmSync(app, { recursive: true, force: true });

if (!publish) {
  console.log("Built and signed. Not published.");
  process.exit(0);
}
// The website's download buttons point at GitHub: it hosts plain .dmg and .apk files and counts downloads
// (shown on /stats.html). Published first, so the website never offers a version that is not there yet.
run("GitHub downloads", "gh", [
  "release", "create", tag, "-R", repo, "--latest", "--title", `Fennec ${version}`,
  "--notes", `${args[1] ?? ""}\n\nDownload **Fennec-macOS.dmg** for a Mac with an Apple chip, or **Fennec-Android.apk** for Android. Installed apps update themselves.`,
  join(releases, "Fennec-macOS.dmg"), join(releases, "Fennec-Android.apk"),
]);
run("Publish", "node", ["scripts/deploy-firebase.mjs"]);
// The new files take a little while to reach every server
let live;
for (let tries = 0; tries < 12 && live?.version !== version; tries++) {
  if (tries > 0) await new Promise((done) => setTimeout(done, 5000));
  live = await (await fetch(`${site}/updates.json?${Date.now()}`)).json();
}
if (live.version !== version) throw new Error(`The website still offers ${live.version}.`);
for (const url of [...Object.values(live.platforms).map((p) => p.url), live.android.url]) {
  const res = await fetch(url, { method: "HEAD" });
  if (!res.ok || !/octet-stream|gzip|zip/.test(res.headers.get("content-type") ?? "")) throw new Error(`${url} is not available.`);
}
console.log(`Fennec ${version} is live. Installed apps will update themselves.`);
