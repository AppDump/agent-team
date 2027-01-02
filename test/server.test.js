// Runs the real server from a throwaway copy, with a stand-in for `claude`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-chat-"));
const port = 20000 + Math.floor(Math.random() * 20000);
const repo = path.join(dir, "alpha-repo"), data = (...p) => path.join(dir, "data", ...p);
let server;

async function call(method, route, body, expected) {
  const r = await fetch(`http://127.0.0.1:${port}/api${route}`, { method, headers: { "Content-Type": "application/json", "X-Agent-Chat": "1" }, body: body && JSON.stringify(body) });
  const out = await r.json();
  assert.equal(r.status, expected ?? (r.ok ? r.status : 200), `${method} ${route}: ${JSON.stringify(out)}`);
  return out;
}
const get = (route, code) => call("GET", route, undefined, code), post = (route, body = {}, code) => call("POST", route, body, code);
async function until(check) {
  for (let i = 0; i < 100; i++) { const v = await check(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); }
  assert.fail("Timed out");
}
const memberIds = async (id) => (await get(`/projects/${id}/channels`)).channels.map((c) => c.id);

before(async () => {
  for (const f of ["server.js", "package.json", "lib", "bin", "prompts", "team", "public", "githooks"]) fs.cpSync(path.join(root, f), path.join(dir, f), { recursive: true });
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ port, claudeCommand: process.execPath, extraArgs: [], allowedHosts: ["laptop.example.ts.net"], projects: [{ name: "Alpha", path: repo }] }));
  server = spawn(process.execPath, ["server.js"], { cwd: dir, stdio: "pipe" });
  await until(() => fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false));
});
after(async () => {
  const closed = new Promise((r) => server.once("exit", r));
  server.kill();
  await closed;   // Windows can't delete a running program's folder
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test("only this computer and a listed private address can use the app", async () => {
  const ask = (host, origin, method = "GET") => new Promise((resolve, reject) => {
    http.request({ host: "127.0.0.1", port, path: method === "GET" ? "/api/boards" : "/api/nothing", method, headers: { host, ...(origin ? { origin } : {}), "X-Agent-Chat": "1" } }, (r) => { r.resume(); resolve(r.statusCode); }).on("error", reject).end();
  });
  assert.equal(await ask("laptop.example.ts.net", "https://laptop.example.ts.net"), 200);
  assert.equal(await ask("laptop.example.ts.net", "https://laptop.example.ts.net", "POST"), 404);   // let in; there's just no such route
  for (const [host, origin] of [["other.example.ts.net"], ["evil.com"], ["laptop.example.ts.net", "https://evil.com"], ["laptop.example.ts.net", "http://127.0.0.1:1"], [`127.0.0.1:${port}`, "https://laptop.example.ts.net"]]) {
    assert.equal(await ask(host, origin), 403, `${host} from ${origin}`);
  }
});

test("the notification service worker is served from the root, as JavaScript", async () => {
  const r = await fetch(`http://127.0.0.1:${port}/sw.js`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /javascript/);
  assert.match(await r.text(), /notificationclick/);
});

test("an existing team already has a board; a team without a folder gets one later", async () => {
  assert.deepEqual((await get("/boards")).map((b) => [b.projectId, b.id, b.name, b.last]), [["alpha", "main", "Alpha", true]]);
  const { id } = await post("/teams", { name: "Beta", path: "", agents: ["developer"] });
  assert.deepEqual(await memberIds(id), ["scrum-master", "scrum-master-direct", "developer"]);
  assert.ok((await get("/boards")).some((b) => b.projectId === id && b.name === "Beta"));
  await post(`/teams/${id}/folder`, { path: repo }, 409);
  await post(`/teams/${id}/folder`, { path: path.join(dir, "nope") }, 400);
  await post("/teams", { name: "beta", agents: [] }, 409);
});

test("an introduced agent can be picked again for another team, even after its first team is gone", async () => {
  await post("/agents", { role: "QA", does: "Tests things very well" }, 400);
  const a = await post("/agents", { role: "Security Reviewer", does: "Checks each change for security problems" }, 201);
  const { id } = await post("/teams", { name: "Gamma", agents: ["qa", a.id] });
  assert.ok((await memberIds(id)).includes("security-reviewer"));
  await until(async () => (await get("/projects/hr/channels/hr/messages")).messages.some((m) => m.label === "New agent"));
  await post(`/teams/${id}/agents`, { agents: ["ba"] });
  assert.deepEqual(await memberIds(id), ["scrum-master", "scrum-master-direct", "ba"]);
  await post(`/boards/${id}/main/delete`, { confirm: "Gamma" });
  assert.ok((await get("/agents")).some((x) => x.id === "security-reviewer"));
});

test("tasks: add, move, plan into a sprint, and agent edits are noticed", async () => {
  const { id } = await post("/boards/alpha/main/tasks", { title: "Build it" });
  let b = await get("/boards/alpha/main");
  const t = b.tasks.find((x) => x.id === id);
  await post("/boards/alpha/main/move", { ...t, status: "In Dev" });
  await post("/boards/alpha/main/move", { ...t, status: "Nonsense" }, 400);
  await post("/boards/alpha/main/sprints", { name: "Sprint 1", from: "2027-01-08", to: "2027-01-01" }, 400);
  await post("/boards/alpha/main/sprints", { name: "Sprint 1", from: "2027-01-01", to: "2027-01-08" });
  await post("/boards/alpha/main/sprints", { name: "sprint 1", from: "2027-01-01", to: "2027-01-08" }, 409);
  await post("/boards/alpha/main/plan", { key: id, sprint: "Sprint 1" });
  b = await get("/boards/alpha/main");
  assert.deepEqual(b.tasks.map((x) => [x.status, x.sprint, x.moved.by]), [["In Dev", "Sprint 1", "You"]]);

  const file = data("alpha", "team", "board.md");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("In Dev |", "In QA |"));
  await until(async () => (await get("/boards/alpha/main")).tasks[0].moved.by === "An agent");
  const moves = (await get("/projects/alpha/channels/scrum-master/messages")).messages.filter((m) => m.role === "move");
  assert.deepEqual(moves.map((m) => [m.by, m.status]), [["You", "Backlog"], ["You", "In Dev"], ["An agent", "In QA"]]);
});

test("a team lives until its last board is deleted", async () => {
  const b = await post("/boards", { team: "alpha", name: "Alpha Mobile" });
  await post("/boards", { team: "alpha", name: "alpha mobile" }, 409);
  await post("/boards/alpha/main/delete", { confirm: "wrong" }, 400);
  assert.equal((await post("/boards/alpha/main/delete", { confirm: "Alpha" })).teamDeleted, false);
  await post("/projects/alpha/channels/scrum-master/messages", { text: "hi" });            // a run must not bring the deleted board back
  await until(async () => !(await get("/projects/alpha/channels/scrum-master/messages")).running);
  assert.deepEqual((await get("/boards")).filter((x) => x.projectId === "alpha").map((x) => x.id), [b.id]);

  await post(`/boards/alpha/${b.id}/archive`);
  await post(`/boards/alpha/${b.id}/tasks`, { title: "x" }, 409);
  await post("/projects/alpha/channels/scrum-master/messages", { text: "hi" }, 409);
  await post(`/boards/alpha/${b.id}/restore`);
  await post(`/boards/alpha/${b.id}/tasks`, { title: "x" }, 201);

  assert.equal((await post(`/boards/alpha/${b.id}/delete`, { confirm: "Alpha Mobile" })).teamDeleted, true);
  assert.ok(!(await get("/projects")).some((p) => p.id === "alpha"));
  assert.ok(!fs.existsSync(data("alpha")));
  assert.ok(fs.existsSync(repo), "the project's own folder is untouched");
});
