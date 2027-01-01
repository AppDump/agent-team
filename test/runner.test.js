// AC-008: smart follow-ups while a channel is busy. These tests exercise the routing DECISION
// and the concurrency bookkeeping without spawning a real `claude`: the classifier, the child
// spawn and killTree are all injected. A fake child is an EventEmitter with a pid; "finishing"
// a run means emitting 'exit', which lets the run's file-follower close and clear its timer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Runner, foldLeadIn } from "../lib/runner.js";
import { Store } from "../lib/store.js";

const POLL = 5;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// A Runner wired entirely to fakes, plus a temp appRoot/project so nothing touches the real data/.
function setup({ smartFollowups = false, classify } = {}) {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ac008-"));
  const projPath = path.join(appRoot, "repo");
  fs.mkdirSync(projPath, { recursive: true });
  // #runPrompt reads prompts/unattended.md relative to appRoot; seed a stub so runs can start.
  fs.mkdirSync(path.join(appRoot, "prompts"), { recursive: true });
  fs.writeFileSync(path.join(appRoot, "prompts", "unattended.md"), "Work unattended.\n");

  const spawned = [], killed = [], messages = [];
  let classifierCalls = 0;

  const spawnChild = ({ args, files }) => {
    const c = new EventEmitter();
    c.pid = 9000 + spawned.length;
    c.unref = () => {};
    c.kill = () => { if (!c.done) { c.done = true; c.emit("exit", null); } };
    c.stdin = { end() {} };
    c.args = args;
    c.files = files;
    try { c.prompt = fs.readFileSync(files.prompt, "utf8"); } catch { c.prompt = ""; }
    spawned.push(c);
    return c;
  };

  const classifyFollowup = (...a) => {
    classifierCalls++;
    return Promise.resolve(classify ? classify(...a) : "fold");
  };

  // Killing a run emits 'exit' on its fake child, so stop() also drains the follower timers.
  const killTree = (pid) => {
    killed.push(pid);
    const c = spawned.find((x) => x.pid === pid && !x.done);
    if (c) { c.done = true; c.emit("exit", null); }
  };

  const runner = new Runner({
    store: new Store(path.join(appRoot, "data")),
    appRoot,
    getConfig: () => ({ claudeCommand: "claude", permissionMode: "bypassPermissions", extraArgs: [], port: 4317 }),
    spawnChild, classifyFollowup, killTree, pollMs: POLL,
  });
  runner.on("message", (d) => messages.push(d.message));

  const project = {
    id: "ac008-" + path.basename(appRoot),
    name: "Test", path: projPath,
    teamDir: path.join(appRoot, "team"),
    notesFile: path.join(appRoot, "notes.md"),
    smartFollowups,
  };

  // Let one run finish and any follow-on run it triggers via #next start up.
  const finish = async (c) => { if (c && !c.done) { c.done = true; c.emit("exit", 0); } await delay(POLL * 6); };
  // Drain every live run (looping, since closing one can start the next queued one).
  const drain = async () => {
    for (let i = 0; i < 12; i++) {
      const live = spawned.filter((c) => !c.done);
      for (const c of live) { c.done = true; c.emit("exit", 0); }
      await delay(POLL * 4);
      if (!spawned.some((c) => !c.done)) break;
    }
  };
  const cleanup = async () => { await drain(); try { fs.rmSync(appRoot, { recursive: true, force: true }); } catch {} };

  return {
    runner, project, store: runner.store, channel: "developer",
    spawned, killed, messages, finish, drain, cleanup,
    calls: () => classifierCalls,
  };
}

const job = (runner, project, channel) => runner.jobs.get(runner.key(project.id, channel));
const sessionArg = (args) => {
  const i = args.indexOf("--session-id");
  return i >= 0 ? { flag: "--session-id", id: args[i + 1] } : null;
};
const resumeArg = (args) => {
  const i = args.indexOf("--resume");
  return i >= 0 ? { flag: "--resume", id: args[i + 1] } : null;
};

// ---------- foldLeadIn (pure) ----------

test("foldLeadIn wraps the follow-up as a mid-task addition", () => {
  const out = foldLeadIn("also handle empty input");
  assert.match(out, /While you were working on the above, the user added: also handle empty input/);
  assert.match(out, /Finish your current work and incorporate this\./);
});

// ---------- flag OFF: exactly today's behavior ----------

test("flag OFF: a follow-up sent mid-run queues, with no classifier call", async () => {
  const t = setup({ smartFollowups: false });
  t.runner.enqueue(t.project, t.channel, "task one");
  assert.equal(t.spawned.length, 1, "primary run started");
  t.runner.enqueue(t.project, t.channel, "task two");           // sent while busy
  assert.equal(t.spawned.length, 1, "follow-up did NOT start a second run");
  assert.equal(job(t.runner, t.project, t.channel).queue.length, 1, "follow-up is queued");
  assert.equal(t.calls(), 0, "classifier was never called");
  await t.cleanup();
});

// ---------- classifier says "fold" ----------

test("fold: follow-up is queued, flagged, a notice is posted, and the lead-in is applied when it runs", async () => {
  const t = setup({ smartFollowups: true, classify: () => "fold" });
  t.runner.enqueue(t.project, t.channel, "build the login form");
  assert.equal(t.spawned.length, 1);
  await t.runner.enqueue(t.project, t.channel, "also validate the email field");

  const q = job(t.runner, t.project, t.channel).queue;
  assert.equal(t.calls(), 1, "classifier was consulted");
  assert.equal(t.spawned.length, 1, "fold does NOT start a second run");
  assert.equal(q.length, 1, "follow-up queued");
  assert.equal(q[0].fold, true, "queued item marked as a fold");
  assert.ok(t.messages.some((m) => /Queued — I'll continue/.test(m.text || "")), "notice posted to the channel");

  // Let the primary finish so the folded item runs: its prompt must carry the mid-task lead-in.
  await t.finish(t.spawned[0]);
  assert.equal(t.spawned.length, 2, "folded item ran after the primary");
  assert.match(t.spawned[1].prompt, /While you were working on the above, the user added: also validate the email field/);
  await t.cleanup();
});

// ---------- classifier says "parallel" ----------

test("parallel: a second concurrent run starts with a FRESH session; the channel session is untouched", async () => {
  const t = setup({ smartFollowups: true, classify: () => "parallel" });
  t.store.setSession(t.project.id, t.channel, "SESS-CHANNEL");   // pre-existing channel conversation

  t.runner.enqueue(t.project, t.channel, "refactor the parser");
  assert.equal(t.spawned.length, 1);
  assert.deepEqual(resumeArg(t.spawned[0].args), { flag: "--resume", id: "SESS-CHANNEL" }, "primary resumes the channel session");

  await t.runner.enqueue(t.project, t.channel, "separately, update the changelog");

  const j = job(t.runner, t.project, t.channel);
  assert.equal(t.spawned.length, 2, "a second, concurrent run started");
  assert.ok(j.child, "primary run still active");
  assert.equal(j.parallels.length, 1, "one parallel side-run tracked");

  const sess = sessionArg(t.spawned[1].args);
  assert.ok(sess, "parallel run uses --session-id (a fresh session), not --resume");
  assert.equal(resumeArg(t.spawned[1].args), null, "parallel run never --resume's the busy session");
  assert.notEqual(sess.id, "SESS-CHANNEL", "parallel session id is fresh, not the channel's");
  assert.equal(t.store.getSession(t.project.id, t.channel), "SESS-CHANNEL", "channel session id is unchanged");

  assert.equal(t.runner.status(t.project.id, t.channel).runningCount, 2, "status reports two runs on the channel");
  await t.cleanup();
});

// ---------- classifier error/timeout → fold ----------

test("classifier error falls back to fold (safe, today-like behavior)", async () => {
  const t = setup({ smartFollowups: true, classify: () => { throw new Error("classifier down"); } });
  t.runner.enqueue(t.project, t.channel, "write the migration");
  await t.runner.enqueue(t.project, t.channel, "and add a rollback");

  const q = job(t.runner, t.project, t.channel).queue;
  assert.equal(t.spawned.length, 1, "no parallel run on classifier failure");
  assert.equal(q.length, 1, "follow-up queued instead");
  assert.equal(q[0].fold, true, "treated as a fold");
  await t.cleanup();
});

// ---------- stop() kills every run on the channel ----------

test("stop() kills both the primary and the parallel run, and clears the queue", async () => {
  const t = setup({ smartFollowups: true, classify: () => "parallel" });
  t.runner.enqueue(t.project, t.channel, "long build");
  await t.runner.enqueue(t.project, t.channel, "independent audit");

  const j = job(t.runner, t.project, t.channel);
  const primaryPid = j.child.saved.pid;
  const parallelPid = j.parallels[0].saved.pid;

  const ok = t.runner.stop(t.project.id, t.channel);
  assert.equal(ok, true);
  assert.ok(t.killed.includes(primaryPid), "primary run was killed");
  assert.ok(t.killed.includes(parallelPid), "parallel run was killed");
  assert.equal(j.queue.length, 0, "queue cleared");
  await t.cleanup();
});
