// Publishes the website, downloads and database rules.
//
//   node scripts/deploy-firebase.mjs            everything
//   node scripts/deploy-firebase.mjs --rules    only the database rules
//   node scripts/deploy-firebase.mjs --print    shows the rules that would be deployed
//
// firebase/members.local.json (not in git) lists the account ids that may use this project, for example
// ["abc123"]. Without it, every signed-in account may.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("../firebase/", import.meta.url));
const args = process.argv.slice(2);
const project = JSON.parse(readFileSync(`${dir}.firebaserc`, "utf8")).projects.default;

const membersFile = `${dir}members.local.json`;
const members = existsSync(membersFile) ? JSON.parse(readFileSync(membersFile, "utf8")) : null;
if (members && (!Array.isArray(members) || members.length === 0 || !members.every((m) => /^[\w-]{1,128}$/.test(m)))) {
  throw new Error("members.local.json must be a list of account ids.");
}

let rules = readFileSync(`${dir}firestore.rules`, "utf8");
if (members) {
  const open = /function isMember\(\) \{\s*return true;\s*\}/;
  if (!open.test(rules)) throw new Error("isMember() was not found in firestore.rules.");
  rules = rules.replace(open, `function isMember() {\n      return request.auth.uid in ${JSON.stringify(members)};\n    }`);
}
if (args.includes("--print")) {
  process.stdout.write(rules);
  process.exit(0);
}

const rulesFile = "firestore.deploy.rules";
const configFile = "firebase.deploy.json";
const config = JSON.parse(readFileSync(`${dir}firebase.json`, "utf8"));
config.firestore.rules = rulesFile;
try {
  if (!args.includes("--rules")) {
    // The apps read this to know where to sign in, so no project details are built into them
    const res = await fetch(`https://${project}.web.app/__/firebase/init.json`);
    if (!res.ok) throw new Error(`Could not read the project's web config (${res.status}).`);
    const web = await res.json();
    writeFileSync(`${dir}public/login.json`, JSON.stringify({ config: web, inviteOnly: Boolean(members) }));
  }
  writeFileSync(`${dir}${rulesFile}`, rules);
  writeFileSync(`${dir}${configFile}`, JSON.stringify(config));
  const only = args.includes("--rules") ? "firestore:rules" : "firestore:rules,hosting";
  execFileSync(
    "npx",
    ["-y", "firebase-tools@latest", "deploy", "--only", only, "--config", configFile, "--project", project, "--non-interactive"],
    { cwd: dir, stdio: "inherit" }
  );
} finally {
  rmSync(`${dir}${rulesFile}`, { force: true });
  rmSync(`${dir}${configFile}`, { force: true });
}
