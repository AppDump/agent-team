#!/usr/bin/env node
// Installs Agent Chat's pre-push guard into a repo's .git/hooks (local only, never committed).
//   node bin/install-git-guard.mjs "D:\Development\trinote2.0"
// Blocks for everyone: pushing to main/master, force pushes, deleting remote branches.
// Blocks for agents only (CLAUDECODE=1): pushing anything that isn't feature/*.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repo = process.argv[2];
if (!repo) { console.error("Usage: node bin/install-git-guard.mjs <repo path>"); process.exit(1); }

const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" }).trim();
let hooksDir;
try {
  const custom = (() => { try { return git("config", "--get", "core.hooksPath"); } catch { return ""; } })();
  if (custom) { console.error(`This repo uses core.hooksPath=${custom}. Copy githooks/pre-push there by hand.`); process.exit(1); }
  hooksDir = path.resolve(repo, git("rev-parse", "--git-path", "hooks"));
} catch (e) { console.error(`Not a git repo: ${repo}`); process.exit(1); }

const source = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "githooks", "pre-push");
const target = path.join(hooksDir, "pre-push");
fs.mkdirSync(hooksDir, { recursive: true });
if (fs.existsSync(target) && !fs.readFileSync(target, "utf8").includes("AI team guard")) {
  fs.copyFileSync(target, target + ".backup");
  console.log("Existing pre-push hook saved as pre-push.backup");
}
fs.writeFileSync(target, fs.readFileSync(source, "utf8").replace(/\r\n/g, "\n"), { mode: 0o755 });
console.log(`Installed pre-push guard in ${target}`);
