// The Update button, against a throwaway "GitHub" and clone.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-chat-update-"));
const dev = path.join(tmp, "dev"), app = path.join(tmp, "app"), hub = path.join(tmp, "hub.git");
const port = 40000 + Math.floor(Math.random() * 20000);
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=none", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const release = (file, text, message) => { fs.appendFileSync(path.join(dev, file), text); git(dev, "add", "-A"); git(dev, "commit", "-qm", message); git(dev, "push", "-q", "origin", "main"); };
const call = async (method) => { const r = await fetch(`http://127.0.0.1:${port}/api/update`, { method, headers: { "X-Agent-Chat": "1" } }); return [r.status, await r.json()]; };
let server;
const start = async () => {
  server = spawn(process.execPath, ["server.js"], { cwd: app, stdio: "ignore", env: { ...process.env, AGENT_CHAT_LOOP: "1" } });
  server.done = new Promise((r) => server.once("exit", r));
  for (let i = 0; i < 100; i++) { if (await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false)) return; await new Promise((r) => setTimeout(r, 100)); }
  assert.fail("didn't start");
};
after(async () => { server.kill(); await server.done; fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

test("update pulls main and restarts, refuses a broken version, and leaves other branches alone", async () => {
  fs.mkdirSync(dev);
  for (const f of ["server.js", "package.json", ".gitignore", "lib", "bin", "prompts", "team", "public", "config.example.json"]) fs.cpSync(path.join(root, f), path.join(dev, f), { recursive: true });
  git(tmp, "init", "-q", "--bare", "-b", "main", hub);
  git(dev, "init", "-q", "-b", "main"); git(dev, "add", "-A"); git(dev, "commit", "-qm", "first"); git(dev, "remote", "add", "origin", hub); git(dev, "push", "-q", "origin", "main");
  git(tmp, "clone", "-q", hub, app);
  fs.writeFileSync(path.join(app, "config.json"), JSON.stringify({ port, projects: [] }));
  await start();
  assert.deepEqual(await call("GET"), [200, { changes: [], pullable: true }]);

  release("server.js", "\nthrow new Error('broken release');\n", "broken");
  release("lib/store.js", "\nimport './missing.js';\n", "more broken");
  const before = git(app, "rev-parse", "HEAD");
  const [status, body] = await call("POST");
  assert.equal(status, 500);
  assert.match(body.error, /keeps running/);
  assert.equal(git(app, "rev-parse", "HEAD"), before);
  assert.equal((await call("GET"))[0], 200);

  git(dev, "revert", "--no-edit", "HEAD", "HEAD~1"); release("README.md", "ok\n", "AC-1: works again");
  assert.equal((await call("POST"))[0], 200);
  assert.equal(await server.done, 75);
  assert.equal(git(app, "rev-parse", "HEAD"), git(dev, "rev-parse", "HEAD"));

  git(app, "checkout", "-qb", "feature/wip");
  release("README.md", "ok\n", "AC-2: next");
  await start();
  assert.equal((await call("GET"))[1].pullable, false);
  const wip = git(app, "rev-parse", "HEAD");
  assert.equal((await call("POST"))[0], 200);
  assert.equal(await server.done, 75);
  assert.equal(git(app, "rev-parse", "HEAD"), wip);
  await start();
});
