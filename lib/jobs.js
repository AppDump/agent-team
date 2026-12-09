// Background jobs that agents start through Agent Chat (bin/bg.mjs).
// Agent Chat runs them itself, so it always knows when they're really done: the member's
// spinner keeps going until the job exits, and then the agent is woken up with the result.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { teamDir } from "./projects.js";

const IS_WIN = process.platform === "win32";

export class Jobs extends EventEmitter {
  constructor({ dataDir }) {
    super();
    this.file = path.join(dataDir, "jobs.json");
    this.jobs = new Map();
    this.#load();
    // Jobs that outlived a restart of Agent Chat: keep watching them by process id.
    setInterval(() => this.#pollOrphans(), 5000).unref();
  }

  list(projectId, channel) {
    return [...this.jobs.values()].filter((j) => j.status === "running" && j.projectId === projectId && (!channel || j.channel === channel));
  }

  start(project, { channel, title, command, cwd }) {
    const id = `job-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
    const dir = path.join(teamDir(project), "jobs");
    fs.mkdirSync(dir, { recursive: true });
    const log = path.join(dir, `${id}.log`);
    fs.writeFileSync(log, "");
    // bash writes the log itself (Git Bash on Windows rejects inherited file handles), which
    // also keeps the job logging if Agent Chat restarts while it runs.
    const logForBash = log.replaceAll("\\", "/").replaceAll("'", "'\\''");
    const child = spawn(findBash(), ["-lc", `exec >>'${logForBash}' 2>&1\n${command}`], {
      cwd: cwd && fs.existsSync(cwd) ? cwd : project.path,
      env: process.env,
      stdio: "ignore",
      windowsHide: true,
      detached: !IS_WIN,
    });
    const job = {
      id, projectId: project.id, channel, title: String(title || command).slice(0, 120), command,
      pid: child.pid, log, startedAt: Date.now(), status: "running",
    };
    this.jobs.set(id, job);
    this.#save();
    child.on("exit", (code) => this.#finish(job, code));
    child.on("error", (e) => { fs.appendFileSync(log, `\n[Agent Chat] Could not start: ${e.message}\n`); this.#finish(job, -1); });
    this.emit("change", job);
    return job;
  }

  stop(id) {
    const job = this.jobs.get(id);
    if (!job || job.status !== "running") return false;
    job.stopped = true;
    if (IS_WIN) execFile("taskkill", ["/pid", String(job.pid), "/T", "/F"], () => {});
    else { try { process.kill(-job.pid, "SIGTERM"); } catch { try { process.kill(job.pid, "SIGTERM"); } catch {} } }
    return true;
  }

  #finish(job, code) {
    if (job.status !== "running") return;
    job.status = "done";
    job.exitCode = code;
    job.endedAt = Date.now();
    this.#save();
    this.emit("change", job);
    this.emit("done", job);
  }

  tail(job, lines = 30) {
    try {
      const text = fs.readFileSync(job.log, "utf8");
      return text.split(/\r?\n/).filter(Boolean).slice(-lines).join("\n").slice(-4000);
    } catch { return ""; }
  }

  #load() {
    try {
      for (const j of JSON.parse(fs.readFileSync(this.file, "utf8"))) {
        if (j.status === "running") j.orphan = true;   // started by a previous Agent Chat process
        this.jobs.set(j.id, j);
      }
    } catch {}
  }

  #save() {
    const keep = [...this.jobs.values()].filter((j) => j.status === "running" || Date.now() - (j.endedAt || 0) < 86_400_000);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(keep, null, 2), "utf8");
  }

  #pollOrphans() {
    for (const j of this.jobs.values()) {
      if (j.status !== "running" || !j.orphan) continue;
      if (!isAlive(j.pid)) this.#finish(j, null);
    }
  }
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

// Agents write bash (Claude Code uses Git Bash on Windows), so run jobs with the same shell.
let bashPath = null;
export function findBash() {
  if (bashPath) return bashPath;
  if (!IS_WIN) return (bashPath = "bash");
  const candidates = [
    process.env.CLAUDE_CODE_GIT_BASH_PATH,
    path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe"),
    path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Git", "bin", "bash.exe"),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"),
  ].filter(Boolean);
  bashPath = candidates.find((c) => fs.existsSync(c)) || "bash";
  return bashPath;
}
