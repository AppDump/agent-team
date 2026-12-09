// Runs Claude Code headless (`claude -p --output-format stream-json`) for one channel at a time,
// keeps each channel's conversation going with --session-id / --resume, and turns the
// event stream into chat messages.
import { spawn, execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import crypto from "node:crypto";
import path from "node:path";
import fs from "node:fs";
import { LEAD_CHANNEL, TEAM_ROOT, expandCommand, listChannels, teamDir, notesFile } from "./projects.js";
import { describeForPrompt } from "./attachments.js";

const IS_WIN = process.platform === "win32";

export class Runner extends EventEmitter {
  constructor({ store, getConfig, appRoot }) {
    super();
    this.store = store;
    this.getConfig = getConfig;
    this.appRoot = appRoot;
    this.jobs = new Map(); // key -> { child, queue: [], startedAt }
    this.delegated = new Map(); // "project::agent" -> number of tasks handed to that agent right now
    this.delegatedProgress = new Map(); // "project::agent" -> { steps, current, plan, startedAt }
    this.guardSettingsFile = writeGuardSettings(appRoot);
  }

  key(projectId, channel) { return `${projectId}::${channel}`; }

  status(projectId, channel) {
    const job = this.jobs.get(this.key(projectId, channel));
    return {
      running: Boolean(job?.child || job?.waiting),
      queued: job?.queue.length || 0,
      startedAt: job?.startedAt || null,
      progress: job?.child || job?.waiting ? job.progress || null : null,
    };
  }

  // files: optional Promise of attachment manifests (resolves once they're prepared).
  enqueue(project, channel, text, files = null) {
    const k = this.key(project.id, channel);
    const job = this.jobs.get(k) || { child: null, queue: [], startedAt: null };
    this.jobs.set(k, job);
    job.queue.push({ text, files });
    this.#emitStatus(project.id, channel);
    if (!job.child) this.#next(project, channel);
  }

  stop(projectId, channel) {
    const job = this.jobs.get(this.key(projectId, channel));
    if (!job) return false;
    job.queue = [];
    if (job.waiting) job.stopped = true;
    if (job.child) {
      job.stopped = true;
      killTree(job.child);
    }
    this.#emitStatus(projectId, channel);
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
  #progress(project, channel, subagent, block, text) {
    let p;
    if (subagent) {
      p = this.delegatedProgress.get(this.key(project.id, subagent));
      if (!p) return;
    } else {
      p = this.jobs.get(this.key(project.id, channel))?.progress;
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
    if (!item.files) return this.#run(project, channel, job, item.text, false, "");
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
        this.#run(project, channel, job, item.text, false, extra);
      });
  }

  #run(project, channel, job, text, isRetry, extra = "") {
    const cfg = this.getConfig();
    const expanded = expandCommand(project, text);
    const prompt = (expanded ?? text) + extra;

    let sessionId = this.store.getSession(project.id, channel);
    const isNew = !sessionId;
    if (isNew) sessionId = crypto.randomUUID();

    const mode = project.permissionMode || cfg.permissionMode;
    const team = teamDir(project);
    const ch = listChannels(project).find((c) => c.id === channel);
    const args = [
      "-p",
      "--output-format", "stream-json",
      "--verbose",
      "--permission-mode", mode,
      // The team (agents + /standup), the guard hook and the run instructions ride along on every run.
      "--plugin-dir", TEAM_ROOT,
      "--settings", this.guardSettingsFile,
      "--append-system-prompt-file", this.#runPrompt(project, team),
      "--add-dir", team,
      ...(project.addDirs || []).flatMap((d) => ["--add-dir", d]),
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
      AGENT_CHAT_GUARD_EXTRA: JSON.stringify(project.guard?.extraBlocked || []),
      AGENT_TEAM_DIR: team,
    };

    let child;
    try {
      // The prompt goes in on stdin, so no user text ever touches the shell.
      child = spawn(cfg.claudeCommand, IS_WIN ? args.map(quoteWin) : args, {
        cwd: project.path,
        env,
        shell: IS_WIN,           // needed to run claude.cmd on Windows
        windowsHide: true,
        detached: !IS_WIN,       // lets us kill the whole process group on Linux/macOS
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      this.#post(project.id, channel, { role: "system", text: `Could not start Claude Code: ${err.message}` });
      return this.#finish(project, channel, job);
    }

    job.child = child;
    job.startedAt = job.startedAt || Date.now();
    job.progress = { steps: 0, current: "Starting…", plan: null };
    job.stopped = false;
    this.#emitStatus(project.id, channel);

    const state = { gotResult: false, sawInit: false, stderr: "", subagents: new Map(), open: new Map(), lastText: null };
    let buf = "";

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) this.#handleLine(project, channel, line, state, sessionId);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c) => { state.stderr = (state.stderr + c).slice(-4000); });

    child.on("error", (err) => {
      this.#post(project.id, channel, {
        role: "system",
        text: `Could not run \`${cfg.claudeCommand}\`: ${err.message}. Check "claudeCommand" in config.json.`,
      });
    });

    child.on("close", (code) => {
      if (buf.trim()) this.#handleLine(project, channel, buf.trim(), state, sessionId);
      job.child = null;
      for (const agent of state.open.values()) this.#delegate(project.id, agent, -1);
      state.open.clear();

      const notFound = /no conversation found|session.*not found/i.test(state.stderr);
      if (!isNew && notFound && !isRetry) {
        // The saved session is gone (deleted or cleaned up). Start a fresh one and retry once.
        this.store.setSession(project.id, channel, null);
        this.#post(project.id, channel, { role: "system", text: "Previous conversation not found, so a new one was started." });
        return this.#run(project, channel, job, text, true, extra);
      }

      if (job.stopped) {
        this.#post(project.id, channel, { role: "system", text: "Stopped." });
      } else if (!state.gotResult && code !== 0) {
        const tail = state.stderr.trim().split("\n").slice(-6).join("\n");
        this.#post(project.id, channel, {
          role: "system",
          text: `Claude Code exited with code ${code}.${tail ? "\n\n```\n" + tail + "\n```" : ""}`,
        });
      }
      this.#finish(project, channel, job);
    });

    child.stdin.on("error", () => {});
    child.stdin.end(prompt);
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
- Team folder: ${team} (board.md, stories/, reports/, standups/). It's outside the repo, so never commit it.

## Project notes
${notes || "(none yet: follow the repo's CLAUDE.md and .claude/context if present)"}
`;
    const file = path.join(path.dirname(team), "run-prompt.md");
    fs.writeFileSync(file, text, "utf8");
    return file;
  }

  #finish(project, channel, job) {
    job.child = null;
    job.startedAt = null;
    job.progress = null;
    this.#emitStatus(project.id, channel);
    this.#next(project, channel);
  }

  #handleLine(project, channel, line, state, sessionId) {
    let ev;
    try { ev = JSON.parse(line); } catch { return; }

    if (ev.type === "system" && ev.subtype === "init") {
      state.sawInit = true;
      this.store.setSession(project.id, channel, ev.session_id || sessionId);
      return;
    }

    const fromSubagent = ev.parent_tool_use_id ? state.subagents.get(ev.parent_tool_use_id) || "subagent" : null;

    if (ev.type === "assistant" && Array.isArray(ev.message?.content)) {
      for (const block of ev.message.content) {
        if (block.type === "text" && block.text?.trim()) {
          if (fromSubagent) {
            this.#post(project.id, channel, { role: "activity", agent: fromSubagent, text: oneLine(block.text, 220) });
          } else {
            state.lastText = block.text;
            this.#post(project.id, channel, { role: "agent", agent: channel, text: block.text });
          }
        } else if (block.type === "tool_use") {
          if (block.name === "Task" || block.name === "Agent") {
            const agent = String(block.input?.subagent_type || "subagent").replace(/^[\w-]+:/, "");   // "team:ba" -> "ba"
            const who = agent;
            state.subagents.set(block.id, who);
            state.open.set(block.id, agent);
            this.#delegate(project.id, agent, +1);
            const lead = this.jobs.get(this.key(project.id, channel))?.progress;
            if (lead && !ev.parent_tool_use_id) { lead.steps++; lead.current = `Waiting on ${agent}: ${oneLine(block.input?.description || "", 80)}`; this.#emitStatus(project.id, channel); }
            this.#post(project.id, channel, {
              role: "activity", agent: fromSubagent || channel, handoff: who,
              text: `Handed to ${who}: ${oneLine(block.input?.description || block.input?.prompt || "", 160)}`,
            });
          } else {
            const text = describeTool(block.name, block.input);
            this.#post(project.id, channel, { role: "activity", agent: fromSubagent || channel, tool: block.name, text });
            this.#progress(project, channel, ev.parent_tool_use_id ? state.open.get(ev.parent_tool_use_id) : null, block, text);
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
      if (ev.session_id) this.store.setSession(project.id, channel, ev.session_id);
      if (ev.is_error || (ev.subtype && ev.subtype !== "success")) {
        const detail = typeof ev.result === "string" && ev.result ? ev.result : ev.subtype;
        this.#post(project.id, channel, { role: "system", text: `The run ended with an error: ${detail}` });
      } else if (typeof ev.result === "string" && ev.result.trim() && ev.result !== state.lastText && !state.lastText) {
        this.#post(project.id, channel, { role: "agent", agent: channel, text: ev.result });
      }
      this.#post(project.id, channel, {
        role: "meta",
        text: [
          ev.num_turns != null ? `${ev.num_turns} turns` : null,
          ev.duration_ms != null ? `${Math.round(ev.duration_ms / 1000)}s` : null,
        ].filter(Boolean).join(" · "),
      });
    }
  }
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

function killTree(child) {
  if (IS_WIN) {
    execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], () => {});
  } else {
    try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
  }
}
