// Runs Claude Code headless (`claude -p --output-format stream-json`) for one channel at a time,
// keeps each channel's conversation going with --session-id / --resume, and turns the
// event stream into chat messages.
//
// Runs are independent of Agent Chat itself: Claude Code writes its output to a file in
// data/<team>/runs/, which we follow. If Agent Chat restarts (e.g. for an update), it finds the
// runs that are still going in data/runs.json, rebuilds their progress from the file and keeps
// following them, so an update never stops an agent's work. Queued messages survive too.
import { spawn, execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import crypto from "node:crypto";
import path from "node:path";
import fs from "node:fs";
import { LEAD_CHANNEL, TEAM_ROOT, expandCommand, listChannels, teamDir, notesFile, crewDir, boardsOf, boardFile } from "./projects.js";
import { safeName } from "./store.js";
import { describeForPrompt } from "./attachments.js";

const IS_WIN = process.platform === "win32";

export class Runner extends EventEmitter {
  constructor({ store, getConfig, appRoot, spawnChild, classifyFollowup, killTree: killTreeFn, pollMs } = {}) {
    super();
    this.store = store;
    this.getConfig = getConfig;
    this.appRoot = appRoot;
    this.jobs = new Map(); // key -> { child, parallels: [], queue: [], startedAt }
    this.delegated = new Map(); // "project::agent" -> number of tasks handed to that agent right now
    this.delegatedProgress = new Map(); // "project::agent" -> { steps, current, plan, startedAt }
    this.guardSettingsFile = writeGuardSettings(appRoot);
    this.stateFile = path.join(appRoot, "data", "runs.json");
    // Injectable for tests (so unit tests never shell out to real `claude`):
    this.spawnChild = spawnChild || defaultSpawnChild;            // spawns the claude child, returns it
    this.classifyFollowup = classifyFollowup                       // smart follow-up router (AC-008)
      || ((project, current, followup) => this.#defaultClassify(project, current, followup));
    this.killTree = killTreeFn || killTree;
    this.pollMs = pollMs || 400;                                   // run-output follow interval
  }

  // ---------- surviving restarts ----------
  #persist() {
    const runs = [], queues = {};
    for (const [k, job] of this.jobs) {
      if (job.child) runs.push(job.child.saved);
      for (const r of job.parallels || []) runs.push(r.saved);   // parallel side-runs survive a restart too
      if (job.queue.length) queues[k] = job.queue.map((q) => ({ text: q.text, ids: q.ids || [], fold: q.fold || undefined }));
    }
    try { fs.writeFileSync(this.stateFile, JSON.stringify({ runs, queues }, null, 2), "utf8"); } catch {}
  }

  // Called once at startup: pick up runs that were going when Agent Chat stopped, and queued messages.
  resume(findProject, attachments) {
    let saved;
    try { saved = JSON.parse(fs.readFileSync(this.stateFile, "utf8")); } catch { return; }
    for (const r of saved.runs || []) {
      const project = findProject(r.project);
      if (!project) continue;
      const job = this.#job(project.id, r.channel);
      this.#attach(project, r.channel, job, r, true, Boolean(r.parallel));
    }
    for (const [k, items] of Object.entries(saved.queues || {})) {
      const [pid, channel] = k.split("::");
      const project = findProject(pid);
      if (!project) continue;
      const job = this.#job(project.id, channel);
      for (const it of items) {
        job.queue.push({ text: it.text, ids: it.ids, fold: it.fold, files: it.ids?.length ? attachments.ready(project, it.ids) : null });
      }
      this.#emitStatus(project.id, channel);
      if (!job.child) this.#next(project, channel);
    }
    this.#persist();
  }

  #job(projectId, channel) {
    const k = this.key(projectId, channel);
    if (!this.jobs.has(k)) this.jobs.set(k, { child: null, parallels: [], queue: [], startedAt: null });
    return this.jobs.get(k);
  }

  key(projectId, channel) { return `${projectId}::${channel}`; }

  status(projectId, channel) {
    const job = this.jobs.get(this.key(projectId, channel));
    const parallels = job?.parallels?.length || 0;
    const running = Boolean(job?.child || job?.waiting || parallels);
    return {
      running,
      // How many runs are live on this channel at once (primary + any parallel side-runs). >1 with smart follow-ups.
      runningCount: (job?.child || job?.waiting ? 1 : 0) + parallels,
      queued: job?.queue.length || 0,
      startedAt: job?.startedAt || null,
      progress: running ? job.progress || null : null,
    };
  }

  // What one channel is working through, for the team's task checklist.
  work(projectId, channel) {
    const job = this.jobs.get(this.key(projectId, channel));
    const view = (r) => ({ text: r.saved.text, startedAt: r.saved.startedAt, progress: r.progress });
    return {
      current: job?.child ? view(job.child) : null,
      queue: (job?.queue || []).map((q) => q.text),
      parallel: (job?.parallels || []).map(view),
      done: job?.done || [],
    };
  }

  // files: optional Promise of attachment manifests (resolves once they're prepared); ids: their ids.
  enqueue(project, channel, text, files = null, ids = []) {
    const job = this.#job(project.id, channel);
    // AC-008: smart follow-ups. When opted in AND a run is already active on this channel, a
    // follow-up is classified as a refinement ("fold" → queue, existing behavior) or an
    // independent task ("parallel" → its own concurrent run). Off by default: exactly as before.
    if (job.child && project.smartFollowups === true) {
      return this.#smartEnqueue(project, channel, job, { text, files, ids });
    }
    job.queue.push({ text, files, ids });
    this.#emitStatus(project.id, channel);
    this.#persist();
    if (!job.child) this.#next(project, channel);
  }

  // Classify a follow-up sent mid-run, then either fold it into the queue or start a parallel run.
  // Returns a promise (awaited by tests); never throws — any classifier problem falls back to "fold".
  async #smartEnqueue(project, channel, job, item) {
    const current = job.child?.saved?.text || "";
    let mode = "fold";
    try { mode = await this.classifyFollowup(project, current, item.text); } catch { mode = "fold"; }

    // The primary run may have finished while we were classifying. If so, there is no busy session
    // to protect: queue it normally so it resumes the channel session (today's behavior).
    if (!job.child) {
      job.queue.push(item);
      this.#emitStatus(project.id, channel);
      this.#persist();
      return this.#next(project, channel);
    }
    if (mode === "parallel") return this.#startParallel(project, channel, job, item);

    // Fold: keep it queued behind the active run (which resumes the session with full context),
    // mark it so #next prepends a mid-task lead-in, and tell the user.
    item.fold = true;
    job.queue.push(item);
    this.#post(project.id, channel, { role: "system", text: "Queued — I'll continue with this after the current step." });
    this.#emitStatus(project.id, channel);
    this.#persist();
  }

  // Start a concurrent side-run for this channel. It does NOT resume the busy session (fresh
  // --session-id) and never writes the channel session, so the two runs can't corrupt each other.
  // shortcut: sessions are isolated, but two runs can still edit the same working tree / git repo at
  //   once (no file or branch locking). That's why smartFollowups is opt-in per project. Upgrade with
  //   a per-repo lock or git worktrees if teams want this on by default.
  #startParallel(project, channel, job, item) {
    const go = (extra) => this.#run(project, channel, job, item.text, false, extra, true);
    if (!item.files) return go("");
    Promise.resolve(item.files).then((l) => describeForPrompt(l || [])).catch(() => "").then(go);
  }

  // Cheap/fast classifier: one short Haiku call. Prompt (current task + follow-up) is fed on stdin,
  // so no user text touches the shell. On timeout/error/garbage output → "fold" (the safe path).
  #defaultClassify(project, currentText, followupText) {
    const cfg = this.getConfig();
    const prompt = `A user sent a follow-up message while an agent is in the middle of a task.
CURRENT TASK: ${oneLine(currentText, 600)}
FOLLOW-UP: ${oneLine(followupText, 600)}
If the follow-up refines, adds to, or corrects the CURRENT TASK, it is "fold". If it is a separate, independent task, it is "parallel".
Reply with ONLY strict JSON and nothing else: {"mode":"fold"} or {"mode":"parallel"}.`;
    return new Promise((resolve) => {
      let child, out = "", done = false;
      const finish = (mode) => { if (done) return; done = true; clearTimeout(timer); try { child?.kill(); } catch {} resolve(mode === "parallel" ? "parallel" : "fold"); };
      const timer = setTimeout(() => finish("fold"), 12000);   // short: never block the enqueue path for long
      try {
        child = spawn(cfg.claudeCommand, ["-p", "--model", "claude-haiku-5-5", "--output-format", "text"], { cwd: project.path, shell: IS_WIN, windowsHide: true });
      } catch { return finish("fold"); }
      child.on("error", () => finish("fold"));
      child.stdout?.on("data", (d) => { out += d; });
      child.stdin?.end(prompt);
      child.on("exit", () => { try { finish(JSON.parse(out.match(/\{[^}]*\}/)?.[0] || "{}").mode); } catch { finish("fold"); } });
    });
  }

  stop(projectId, channel) {
    const job = this.jobs.get(this.key(projectId, channel));
    if (!job) return false;
    job.queue = [];
    if (job.waiting) job.stopped = true;
    if (job.child) {
      job.stopped = true;
      this.killTree(job.child.saved.pid);
    }
    for (const run of job.parallels || []) this.killTree(run.saved.pid);   // stop ALL runs on the channel
    this.#emitStatus(projectId, channel);
    this.#persist();
    return true;
  }

  busyCount(projectId, agent) { return this.delegated.get(this.key(projectId, agent)) || 0; }
  busyProgress(projectId, agent) { return this.delegatedProgress.get(this.key(projectId, agent)) || null; }

  #delegate(projectId, agent, delta) {
    const k = this.key(projectId, agent);
    const n = Math.max(0, (this.delegated.get(k) || 0) + delta);
    if (n) this.delegated.set(k, n); else { this.delegated.delete(k); this.delegatedProgress.delete(k); }
    if (delta > 0 && !this.delegatedProgress.has(k)) this.delegatedProgress.set(k, { steps: 0, current: "Starting…", plan: null, startedAt: Date.now() });
    this.emit("busy", { projectId, agent, count: n, progress: this.delegatedProgress.get(k) || null });
  }

  // Live progress: steps taken, the current step, and the agent's to-do list (TodoWrite).
  #progress(project, channel, subagent, block, text, state) {
    let p;
    if (subagent) {
      p = this.delegatedProgress.get(this.key(project.id, subagent));
      if (!p) return;
    } else {
      p = state?.progress;   // this run's own progress (primary shares it with the job; a side-run keeps its own)
      if (!p) return;
    }
    p.steps++;
    if (block.name === "TodoWrite" && Array.isArray(block.input?.todos)) {
      p.plan = block.input.todos.slice(0, 30).map((t) => ({
        text: String(t.content || "").slice(0, 160),
        active: String(t.activeForm || t.content || "").slice(0, 160),
        status: ["pending", "in_progress", "completed"].includes(t.status) ? t.status : "pending",
      }));
    } else {
      p.current = text;
    }
    if (subagent) this.emit("busy", { projectId: project.id, agent: subagent, count: this.busyCount(project.id, subagent), progress: p });
    else this.#emitStatus(project.id, channel);
  }

  #emitStatus(projectId, channel) {
    this.emit("status", { projectId, channel, ...this.status(projectId, channel) });
  }

  #post(projectId, channel, msg) {
    const saved = this.store.appendMessage(projectId, channel, msg);
    this.emit("message", { projectId, channel, message: saved });
    return saved;
  }

  #next(project, channel) {
    const job = this.jobs.get(this.key(project.id, channel));
    if (!job || job.child || job.waiting || job.queue.length === 0) return;
    const item = job.queue.shift();
    this.#persist();
    // A folded follow-up (added mid-task) gets a lead-in so the resumed agent knows the user
    // added it while it was working. Skip for /commands so expansion still matches.
    const text = item.fold && !item.text.startsWith("/") ? foldLeadIn(item.text) : item.text;
    if (!item.files) return this.#run(project, channel, job, text, false, "");
    // Wait for attached files (e.g. video frames, transcripts) before starting the agent.
    job.waiting = true;
    job.startedAt = Date.now();
    this.#emitStatus(project.id, channel);
    Promise.resolve(item.files)
      .then((list) => describeForPrompt(list || []))
      .catch(() => "")
      .then((extra) => {
        job.waiting = false;
        if (job.stopped) { job.stopped = false; return this.#finish(project, channel, job); }
        this.#run(project, channel, job, text, false, extra);
      });
  }

  #run(project, channel, job, text, isRetry, extra = "", parallel = false) {
    const cfg = this.getConfig();
    const expanded = expandCommand(project, text);
    const prompt = (expanded ?? text) + extra;

    // A parallel side-run (AC-008) gets its own fresh session so it never --resume's the busy
    // channel session: two children resuming one session id corrupt each other. It also must not
    // persist its session as the channel session (#handleLine is guarded by state.parallel).
    let sessionId, isNew;
    if (parallel) {
      sessionId = crypto.randomUUID();
      isNew = true;
    } else {
      sessionId = this.store.getSession(project.id, channel);
      isNew = !sessionId;
      if (isNew) sessionId = crypto.randomUUID();
    }

    const mode = project.permissionMode || cfg.permissionMode;
    const team = teamDir(project);
    const ch = listChannels(project).find((c) => c.id === channel);
    const args = [
      "-p",
      "--output-format", "stream-json",
      "--verbose",
      "--permission-mode", mode,
      // The team (agents + /standup), the guard hook and the run instructions ride along on every run.
      ...(project.hr ? [] : ["--plugin-dir", TEAM_ROOT]),
      ...(!project.hr && fs.existsSync(path.join(crewDir(project), ".claude-plugin")) ? ["--plugin-dir", crewDir(project)] : []),
      "--settings", this.guardSettingsFile,
      "--append-system-prompt-file", project.hr ? this.#hrPrompt() : this.#runPrompt(project, team),
      "--add-dir", team,
      ...[...(project.addDirs || []), ...boardsOf(project).map((b) => b.path).filter((d) => d && fs.existsSync(d))].flatMap((d) => ["--add-dir", d]),
      ...(isNew ? ["--session-id", sessionId] : ["--resume", sessionId]),
      ...(ch?.agentArg ? ["--agent", ch.agentArg] : []),
      ...cfg.extraArgs,
    ];

    const env = {
      ...process.env,
      AGENT_CHAT_URL: `http://127.0.0.1:${cfg.port}`,
      AGENT_CHAT_PROJECT: project.id,
      AGENT_CHAT_CHANNEL: channel,
      AGENT_CHAT_NOTIFY: path.join(this.appRoot, "bin", "notify.mjs").replaceAll("\\", "/"),
      AGENT_CHAT_BG: path.join(this.appRoot, "bin", "bg.mjs").replaceAll("\\", "/"),
      AGENT_CHAT_HR: path.join(this.appRoot, "bin", "hr.mjs").replaceAll("\\", "/"),
      AGENT_CHAT_GUARD_EXTRA: JSON.stringify(project.guard?.extraBlocked || []),
      AGENT_TEAM_DIR: team,
    };

    // The run writes to files and doesn't depend on Agent Chat staying up.
    const runsDir = path.join(this.appRoot, "data", safeName(project.id), "runs");
    fs.mkdirSync(runsDir, { recursive: true });
    const id = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
    const files = {
      prompt: path.join(runsDir, `${id}.prompt.txt`),
      out: path.join(runsDir, `${id}.jsonl`),
      err: path.join(runsDir, `${id}.err.txt`),
    };
    fs.writeFileSync(files.prompt, prompt, "utf8");   // the prompt goes in from a file: no user text touches the shell
    fs.writeFileSync(files.out, "");
    fs.writeFileSync(files.err, "");

    let child;
    try {
      child = this.spawnChild({ command: cfg.claudeCommand, args, files, cwd: project.path, env });
    } catch (err) {
      this.#post(project.id, channel, { role: "system", text: `Could not start Claude Code: ${err.message}` });
      return parallel ? undefined : this.#finish(project, channel, job);
    }
    child.unref?.();
    child.on("error", (err) => {
      this.#post(project.id, channel, { role: "system", text: `Could not run \`${cfg.claudeCommand}\`: ${err.message}. Check "claudeCommand" in config.json.` });
    });

    const saved = {
      project: project.id, channel, pid: child.pid, ...files, offset: 0,
      sessionId, isNew, isRetry, text, extra, parallel, startedAt: parallel ? Date.now() : (job.startedAt || Date.now()),
    };
    const run = this.#attach(project, channel, job, saved, false, parallel);
    child.on("exit", (code) => { run.exitCode = code; run.exited = true; });
  }

  // Follow a run's output file. reattached = picked up after an Agent Chat restart: first replay
  // what was already handled (silently) to rebuild progress, then carry on live.
  #attach(project, channel, job, saved, reattached, parallel = false) {
    const run = { saved, exited: false, exitCode: null, reattached, parallel };
    const progress = { steps: 0, current: reattached ? "Reconnected after an Agent Chat restart" : "Starting…", plan: null };
    run.progress = progress;
    if (parallel) {
      (job.parallels ||= []).push(run);   // a side-run: don't touch the primary's child/progress/startedAt
    } else {
      job.child = run;
      job.startedAt = saved.startedAt;
      job.progress = progress;
      job.stopped = false;
    }
    const state = { gotResult: false, sawInit: false, subagents: new Map(), open: new Map(), lastText: null, silent: false, parallel, progress };

    if (reattached && saved.offset > 0) {
      state.silent = true;
      const done = readFrom(saved.out, 0, saved.offset).text;
      for (const line of done.split("\n")) if (line.trim()) this.#handleLine(project, channel, line.trim(), state, saved.sessionId);
      state.silent = false;
    }
    this.#emitStatus(project.id, channel);
    this.#persist();

    let lastAliveCheck = 0;
    const consume = () => {
      // Only handle complete lines; a half-written last line is read again next time.
      const { text } = readFrom(saved.out, saved.offset);
      const lastNl = text.lastIndexOf("\n");
      if (lastNl < 0) return;
      const complete = text.slice(0, lastNl + 1);
      saved.offset += Buffer.byteLength(complete, "utf8");
      for (const line of complete.split("\n")) if (line.trim()) this.#handleLine(project, channel, line.trim(), state, saved.sessionId);
      this.#persist();
    };
    const tick = () => {
      consume();
      let ended = run.exited;
      if (!ended && reattached && Date.now() - lastAliveCheck > 1500) {
        lastAliveCheck = Date.now();
        ended = !isAlive(saved.pid);
      }
      if (!ended) return;
      clearInterval(timer);
      // Final read (including a last line without a newline), then wrap up.
      consume();
      const rest = readFrom(saved.out, saved.offset).text;
      if (rest.trim()) this.#handleLine(project, channel, rest.trim(), state, saved.sessionId);
      this.#closeRun(project, channel, job, run, state);
    };
    const timer = setInterval(tick, this.pollMs);
    return run;
  }

  #closeRun(project, channel, job, run, state) {
    const { saved } = run;
    if (run.parallel) job.parallels = (job.parallels || []).filter((r) => r !== run);
    else job.child = null;
    if (state.gotResult) job.done = [...(job.done || []), saved.text].slice(-3);   // shown ticked off; cleared on restart
    for (const agent of state.open.values()) this.#delegate(project.id, agent, -1);
    state.open.clear();
    const stderr = readFrom(saved.err, 0).text.slice(-4000);
    const code = run.exitCode ?? (state.gotResult ? 0 : null);
    for (const f of [saved.prompt, saved.out, saved.err]) fs.rm(f, { force: true }, () => {});
    this.#persist();

    const notFound = /no conversation found|session.*not found/i.test(stderr);
    if (!saved.isNew && notFound && !saved.isRetry && !run.parallel) {
      // The saved session is gone (deleted or cleaned up). Start a fresh one and retry once.
      // (Parallel runs are always fresh sessions, so this can't apply to them.)
      this.store.setSession(project.id, channel, null);
      this.#post(project.id, channel, { role: "system", text: "Previous conversation not found, so a new one was started." });
      return this.#run(project, channel, job, saved.text, true, saved.extra);
    }

    if (job.stopped) {
      if (!run.parallel) this.#post(project.id, channel, { role: "system", text: "Stopped." });   // one notice covers all runs
    } else if (!state.gotResult && code !== 0) {
      const tail = stderr.trim().split("\n").slice(-6).join("\n");
      this.#post(project.id, channel, {
        role: "system",
        text: `Claude Code ${code == null ? "stopped" : `exited with code ${code}`}.${tail ? "\n\n```\n" + tail + "\n```" : ""}`,
      });
    }

    if (run.parallel) {
      this.#emitStatus(project.id, channel);
      this.#persist();
      this.#next(project, channel);   // a queued item may run now if the primary is idle
    } else {
      this.#finish(project, channel, job);
    }
  }

  // The instructions added to every run: how to work unattended, where the team folder is,
  // and this project's notes.
  #runPrompt(project, team) {
    const base = fs.readFileSync(path.join(this.appRoot, "prompts", "unattended.md"), "utf8");
    let notes = "";
    try { notes = fs.readFileSync(notesFile(project), "utf8").trim(); } catch {}
    const text = `${base}

## This project
- Project: ${project.name || project.id}
- Repository: ${project.path}${(project.addDirs || []).length ? `\n- Also available: ${project.addDirs.join(", ")}` : ""}
- Team folder: ${team} (boards, stories/, reports/, standups/). It's outside the repo, so never commit it.

## Boards
${boardsOf(project).filter((b) => !b.archived).map((b) => `- ${b.name}: ${boardFile(project, b.id)} (project folder: ${b.path || project.path})`).join("\n")}
Ninj watches these live in Agent Chat and can move cards himself, so re-read a board before you edit it. Keep statuses to: Backlog, Refining, Ready, In Dev, In QA, Ready for Ninj, Done, Blocked.${boardsOf(project).length > 1 ? " Put each task on the board of the project it belongs to." : ""}
Sprints he planned in the app are in the matching \`.meta.json\` file next to the board (\`sprints\` and \`plan\`). Read it when planning, but don't edit it.

## Your team (subagent_type to use when handing work over)
${listChannels(project).filter((c) => c.agentArg).map((c) => `- \`${c.agentArg}\`: ${c.name}. ${c.description}`).join("\n")}

## Project notes
${notes || "(none yet: follow the repo's CLAUDE.md and .claude/context if present)"}
`;
    const file = path.join(path.dirname(team), "run-prompt.md");
    fs.writeFileSync(file, text, "utf8");
    return file;
  }

  // HR's instructions plus the current teams and members.
  #hrPrompt() {
    const base = fs.readFileSync(path.join(this.appRoot, "prompts", "hr.md"), "utf8");
    const cfg = this.getConfig();
    const roster = cfg.projects.map((p) => {
      let members = [];
      try { members = listChannels(p).filter((c) => c.agentArg); } catch {}
      return `### ${p.name || p.id} (team id: \`${p.id}\`)\n- Folder: ${p.path}\n${members.map((m) => `- ${m.name} (\`${m.agentArg}\`, ${m.source === "crew" ? "hired for this team" : m.source === "team" ? "standard team member" : "from the repo"})`).join("\n")}`;
    }).join("\n\n");
    const file = path.join(this.appRoot, "data", "hr", "run-prompt.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${base}\n\n## Current teams\n\n${roster || "(no teams yet)"}\n`, "utf8");
    return file;
  }

  #finish(project, channel, job) {
    job.child = null;
    job.startedAt = null;
    job.progress = null;
    this.#emitStatus(project.id, channel);
    this.#persist();
    this.#next(project, channel);
  }

  #handleLine(project, channel, line, state, sessionId) {
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    // While replaying after a restart, rebuild state without re-posting messages.
    const post = (msg) => (state.silent ? null : this.#post(project.id, channel, msg));

    if (ev.type === "system" && ev.subtype === "init") {
      state.sawInit = true;
      // A parallel side-run must NOT claim the channel session, or it clobbers the primary's continuity.
      if (!state.parallel) this.store.setSession(project.id, channel, ev.session_id || sessionId);
      return;
    }

    const fromSubagent = ev.parent_tool_use_id ? state.subagents.get(ev.parent_tool_use_id) || "subagent" : null;

    if (ev.type === "assistant" && Array.isArray(ev.message?.content)) {
      for (const block of ev.message.content) {
        if (block.type === "text" && block.text?.trim()) {
          if (fromSubagent) {
            post({ role: "activity", agent: fromSubagent, text: oneLine(block.text, 220) });
          } else {
            state.lastText = block.text;
            post({ role: "agent", agent: channel, text: block.text });
          }
        } else if (block.type === "tool_use") {
          if (block.name === "Task" || block.name === "Agent") {
            const agent = String(block.input?.subagent_type || "subagent").replace(/^[\w-]+:/, "");   // "team:ba" -> "ba"
            const who = agent;
            state.subagents.set(block.id, who);
            state.open.set(block.id, agent);
            this.#delegate(project.id, agent, +1);
            const lead = state.progress;   // this run's progress (primary's drives the status bar)
            if (lead && !ev.parent_tool_use_id) { lead.steps++; lead.current = `Waiting on ${agent}: ${oneLine(block.input?.description || "", 80)}`; this.#emitStatus(project.id, channel); }
            post({
              role: "activity", agent: fromSubagent || channel, handoff: who,
              text: `Handed to ${who}: ${oneLine(block.input?.description || block.input?.prompt || "", 160)}`,
            });
          } else {
            const text = describeTool(block.name, block.input);
            post({ role: "activity", agent: fromSubagent || channel, tool: block.name, text });
            this.#progress(project, channel, ev.parent_tool_use_id ? state.open.get(ev.parent_tool_use_id) : null, block, text, state);
          }
        }
      }
      return;
    }

    if (ev.type === "user" && Array.isArray(ev.message?.content)) {
      for (const block of ev.message.content) {
        if (block.type === "tool_result" && state.open.has(block.tool_use_id)) {
          this.#delegate(project.id, state.open.get(block.tool_use_id), -1);
          state.open.delete(block.tool_use_id);
        }
      }
      return;
    }

    if (ev.type === "result") {
      state.gotResult = true;
      if (ev.session_id && !state.parallel) this.store.setSession(project.id, channel, ev.session_id);
      if (ev.is_error || (ev.subtype && ev.subtype !== "success")) {
        const detail = typeof ev.result === "string" && ev.result ? ev.result : ev.subtype;
        post({ role: "system", text: `The run ended with an error: ${detail}` });
      } else if (typeof ev.result === "string" && ev.result.trim() && ev.result !== state.lastText && !state.lastText) {
        post({ role: "agent", agent: channel, text: ev.result });
      }
      post({
        role: "meta",
        text: [
          ev.num_turns != null ? `${ev.num_turns} turns` : null,
          ev.duration_ms != null ? `${Math.round(ev.duration_ms / 1000)}s` : null,
        ].filter(Boolean).join(" · "),
      });
    }
  }
}

// Spawn the claude child for one run, wiring stdin from the prompt file and stdout/stderr to the
// run's output files. Extracted so tests can inject a fake and never shell out to real `claude`.
function defaultSpawnChild({ command, args, files, cwd, env }) {
  if (IS_WIN) {
    const cmd = [command, ...args.map(quoteWin), "<", quoteWin(files.prompt), ">", quoteWin(files.out), "2>", quoteWin(files.err)].join(" ");
    return spawn(cmd, { cwd, env, shell: true, windowsHide: true, stdio: "ignore" });
  }
  return spawn("sh", ["-c", 'exec "$0" "$@" < "$AC_IN" > "$AC_OUT" 2> "$AC_ERR"', command, ...args], {
    cwd, env: { ...env, AC_IN: files.prompt, AC_OUT: files.out, AC_ERR: files.err },
    detached: true, stdio: "ignore",
  });
}

// Prepended to a folded follow-up so the resumed agent knows the user added it mid-task.
export function foldLeadIn(text) {
  return `While you were working on the above, the user added: ${text}\nFinish your current work and incorporate this.`;
}

function describeTool(name, input = {}) {
  const rel = (p) => (p ? String(p).split(/[\\/]/).slice(-3).join("/") : "");
  switch (name) {
    case "Bash": return `Ran \`${oneLine(input.command, 140)}\``;
    case "Read": return `Read ${rel(input.file_path)}`;
    case "Write": return `Wrote ${rel(input.file_path)}`;
    case "Edit": case "MultiEdit": return `Edited ${rel(input.file_path)}`;
    case "Grep": return `Searched for "${oneLine(input.pattern, 60)}"`;
    case "Glob": return `Listed files ${oneLine(input.pattern, 60)}`;
    case "TodoWrite": return "Updated the to-do list";
    case "Skill": return `Loaded skill ${input.skill || input.name || ""}`;
    case "WebFetch": return `Fetched ${oneLine(input.url, 80)}`;
    default: return `Used ${name}`;
  }
}

function oneLine(s, max) {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

// Settings passed with --settings: adds the guard as a PreToolUse hook for every tool,
// on top of the project's own .claude/settings.json.
function writeGuardSettings(appRoot) {
  const guard = path.join(appRoot, "bin", "guard.mjs").replaceAll("\\", "/");
  const settings = {
    hooks: {
      PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `node "${guard}"`, timeout: 15 }] }],
    },
  };
  const file = path.join(appRoot, "data", "guard-settings.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2), "utf8");
  return file;
}

// cmd.exe quoting for the fixed arguments we pass (paths, ids, modes). User text never goes here.
function quoteWin(arg) {
  return /[\s"&|<>^()%!]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg;
}

function killTree(pid) {
  if (IS_WIN) {
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], () => {});
  } else {
    try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch {} }
  }
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

// Read a file from byte `from` (up to `to`). Returns the text and the file's current size.
function readFrom(file, from, to) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const end = Math.min(to ?? size, size);
    if (end <= from) return { text: "", size };
    const buf = Buffer.alloc(end - from);
    fs.readSync(fd, buf, 0, buf.length, from);
    return { text: buf.toString("utf8"), size: to ?? size };
  } catch {
    return { text: "", size: from };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
