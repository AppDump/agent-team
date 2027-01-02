// Live task boards. Each board is a markdown file the agents edit directly; this module watches
// those files, works out who moved what, and applies the moves Ninj makes in the app.
// Sprints, sprint planning and "last moved by" live next to the board in <board>.meta.json.
import fs from "node:fs";
import { EventEmitter } from "node:events";
import { BOARD_COLUMNS, appendTask, boardFile, boardsOf, parseBoard, setTaskStatus, teamDir } from "./projects.js";

export const taskKey = (t) => t.id || t.title;
const fail = (code, message) => Object.assign(new Error(message), { code });

export class Boards extends EventEmitter {
  constructor({ getProjects, whoEdited = () => "An agent", pollMs = 1500 }) {
    super();
    Object.assign(this, { getProjects, whoEdited });
    this.mtimes = new Map();
    setInterval(() => this.poll(), pollMs).unref();
  }

  #meta(project, id) {
    let m = {};
    try { m = JSON.parse(fs.readFileSync(this.#metaFile(project, id), "utf8")); } catch {}
    return { sprints: [], plan: {}, moved: {}, ...m };
  }
  #metaFile(project, id) { return boardFile(project, id).replace(/\.md$/, ".meta.json"); }
  #saveMeta(project, id, meta) { teamDir(project); fs.writeFileSync(this.#metaFile(project, id), JSON.stringify(meta, null, 2), "utf8"); }
  #read(project, id) { try { return fs.readFileSync(boardFile(project, id), "utf8"); } catch { return ""; } }

  poll() {
    for (const p of this.getProjects()) {
      for (const b of boardsOf(p)) {
        try {
          const file = boardFile(p, b.id), mtime = fs.statSync(file).mtimeMs;
          if (this.mtimes.get(file) === mtime) continue;
          this.mtimes.set(file, mtime);
          this.sync(p, b.id, this.whoEdited(p, b.id));
        } catch {}   // no file yet, or mid-write: try again next time
      }
    }
  }

  // Compare the board with the last statuses we saw and report what changed.
  sync(project, id, by) {
    const meta = this.#meta(project, id), { tasks } = parseBoard(this.#read(project, id));
    const seen = {}, moves = [], at = new Date().toISOString();
    for (const t of tasks) {
      const k = taskKey(t);
      if (Object.hasOwn(seen, k)) continue;
      seen[k] = t.status;
      if (!meta.seen || meta.seen[k] === t.status) continue;
      meta.moved[k] = { by, at };
      moves.push({ id: t.id, title: t.title, status: t.status, added: !Object.hasOwn(meta.seen, k) });
    }
    meta.seen = seen;
    this.#saveMeta(project, id, meta);
    this.emit("change", { project, board: id, by, moves });
  }

  view(project, id) {
    const meta = this.#meta(project, id), { tasks } = parseBoard(this.#read(project, id));
    const sprints = [];
    for (const t of tasks) if (t.sprint && !sprints.some((s) => s.name === t.sprint)) sprints.push({ name: t.sprint, note: t.sprintNote || "" });
    for (const s of meta.sprints) {
      const same = sprints.find((x) => x.name.toLowerCase() === s.name.toLowerCase());
      same ? Object.assign(same, s) : sprints.push(s);
    }
    return {
      statuses: BOARD_COLUMNS, sprints,
      tasks: tasks.map(({ sprintNote, ...t }) => ({ ...t, sprint: meta.plan[taskKey(t)] ?? t.sprint ?? "", moved: meta.moved[taskKey(t)] || null })),
    };
  }

  #write(project, id, markdown) {
    fs.writeFileSync(boardFile(project, id), markdown, "utf8");
    this.sync(project, id, "You");
    this.mtimes.set(boardFile(project, id), fs.statSync(boardFile(project, id)).mtimeMs);
  }

  move(project, id, task, status) {
    if (!BOARD_COLUMNS.includes(status) || status === "Other") throw fail(400, "Unknown status.");
    this.sync(project, id, this.whoEdited(project, id));   // credit agents for anything they just changed
    const next = setTaskStatus(this.#read(project, id), task, status);
    if (next === null) throw fail(409, "That task has changed on the board. Try again.");
    this.#write(project, id, next);
  }

  add(project, id, title, sprint) {
    if (!String(title || "").trim()) throw fail(400, "Give the task a title.");
    this.sync(project, id, this.whoEdited(project, id));
    const prefix = boardsOf(project).find((b) => b.id === id).name.replace(/[^A-Za-z ]/g, "").split(/\s+/).map((w) => w[0]).join("").toUpperCase().slice(0, 3);
    const r = appendTask(this.#read(project, id), { title, prefix });
    this.#write(project, id, r.markdown);
    if (sprint) this.plan(project, id, r.id, sprint);
    return r.id;
  }

  plan(project, id, key, sprint) {
    if (sprint && !this.view(project, id).sprints.some((s) => s.name === sprint)) throw fail(400, "Unknown sprint.");
    const meta = this.#meta(project, id);
    meta.plan[key] = sprint || "";
    this.#saveMeta(project, id, meta);
    this.emit("change", { project, board: id, by: "You", moves: [] });
  }

  addSprint(project, id, { name, from, to }) {
    name = String(name || "").trim().slice(0, 60);
    if (!name) throw fail(400, "Give the sprint a name.");
    if (["all tasks", "no sprint", ...this.view(project, id).sprints.map((s) => s.name.toLowerCase())].includes(name.toLowerCase())) throw fail(409, "That name is already in use.");
    if (![from, to].every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d || ""))) throw fail(400, "Pick a start and an end date.");
    if (to < from) throw fail(400, "The end date is before the start date.");
    const meta = this.#meta(project, id);
    meta.sprints.push({ name, from, to });
    this.#saveMeta(project, id, meta);
    this.emit("change", { project, board: id, by: "You", moves: [] });
  }

  remove(project, id) {
    fs.rmSync(boardFile(project, id), { force: true });
    fs.rmSync(this.#metaFile(project, id), { force: true });
  }
}
