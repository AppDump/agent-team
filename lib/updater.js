// "Get the latest version": pull main, make sure the new code loads, then restart.
// start.cmd starts the server again when it exits with RESTART_CODE.
import path from "node:path";
import { execFile } from "node:child_process";

export const RESTART_CODE = 75;
const fail = (code, message) => Object.assign(new Error(message), { code });

export class Updater {
  constructor({ appRoot }) {
    this.appRoot = appRoot;
    this.busy = false;
    this.fetchedAt = 0;
    this.started = this.#git("rev-parse", "HEAD").catch(() => null);   // the version that's running, whatever happens to the folder
  }

  #run(cmd, args) {
    return new Promise((resolve, reject) => execFile(cmd, args, { cwd: this.appRoot, encoding: "utf8", timeout: 60_000, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
      (err, out, stderr) => (err ? reject(new Error(String(stderr || err.message).trim().split("\n").slice(-3).join(" "))) : resolve(out.trim()))));
  }
  #git(...args) { return this.#run("git", args); }

  // Only a clean main is ever pulled: on another branch, or with unsaved changes, someone is working in the folder.
  async #pullable() {
    return (await this.#git("branch", "--show-current")) === "main" && !(await this.#git("status", "--porcelain", "--untracked-files=no"));
  }

  async status() {
    const started = await this.started;
    if (!started) return { changes: [], pullable: false };
    const pullable = await this.#pullable();
    if (pullable && Date.now() - this.fetchedAt > 60_000) { await this.#git("fetch", "-q", "origin", "main").catch(() => {}); this.fetchedAt = Date.now(); }
    const changes = await this.#git("log", "--no-merges", "--format=%s", "-30", `${started}..${pullable ? "origin/main" : "HEAD"}`);
    return { changes: changes.split("\n").filter(Boolean), pullable };
  }

  // Leaves everything as it was if the new version doesn't load, so a bad change can't lock you out.
  async update() {
    if (!process.env.AGENT_CHAT_LOOP) throw fail(409, "Agent Chat can only restart itself when it was started with start.cmd.");
    if (this.busy) throw fail(409, "An update is already running.");
    this.busy = true;
    try {
      let before = null;
      if (await this.started && await this.#pullable()) {
        before = await this.#git("rev-parse", "HEAD");
        await this.#git("pull", "-q", "--ff-only", "origin", "main").catch((e) => { throw fail(502, `Couldn't get the latest version: ${e.message}`); });
      }
      await this.#run(process.execPath, [path.join(this.appRoot, "server.js"), "--check"]).catch(async (e) => {
        if (before) await this.#git("reset", "-q", "--keep", before);
        throw fail(500, `The new version doesn't start, so the current one keeps running. ${e.message}`);
      });
    } finally { this.busy = false; }
  }
}
