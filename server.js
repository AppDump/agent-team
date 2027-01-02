// Agent Chat: a local chat app for talking to your Claude Code agents.
// No dependencies, just Node 18+. Listens on 127.0.0.1 only.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "./lib/store.js";
import { Runner } from "./lib/runner.js";
import { Attachments, publicView } from "./lib/attachments.js";
import { Jobs } from "./lib/jobs.js";
import { checkAction } from "./lib/guard-rules.js";
import { loadConfig, saveConfig, listChannels, listCommands, LEAD_CHANNEL, HR_ID, hrProject, crewDir, notesFile, validAgentName, BUILTIN_ROLES, parseMentions, boardFile, boardsOf, isArchived, teamDir, agentCatalogue, setTeamAgents, slugifyName, saveToLibrary, deleteTeamData, teamDataExists, workspaceDir } from "./lib/projects.js";
import { Boards } from "./lib/boards.js";
import { pickFolder } from "./lib/pick-folder.js";
import { Updater, RESTART_CODE } from "./lib/updater.js";
import { execFileSync } from "node:child_process";
import { safeName } from "./lib/store.js";

const appRoot = path.dirname(fileURLToPath(import.meta.url));
let { cfg, file: configFile } = loadConfig(appRoot);
const store = new Store(path.join(appRoot, "data"));
const runner = new Runner({ store, getConfig: () => cfg, appRoot });
const attachments = new Attachments({
  appRoot, getConfig: () => cfg,
  onUpdate: (project, m) => broadcast("attachment", { projectId: project.id, attachment: publicView(m) }),
});
const MAX_UPLOAD = 1024 * 1024 * 1024; // 1 GB

// ---------- background jobs started by agents ----------
const jobs = new Jobs({ dataDir: path.join(appRoot, "data") });
const jobView = (j) => ({ id: j.id, title: j.title, startedAt: j.startedAt, channel: j.channel });
jobs.on("change", (j) => broadcast("jobs", { projectId: j.projectId, channel: j.channel, jobs: jobs.list(j.projectId, j.channel).map(jobView) }));
jobs.on("done", (j) => {
  const project = findProject(j.projectId);
  if (!project) return;
  const secs = Math.round((j.endedAt - j.startedAt) / 1000);
  const took = secs < 90 ? `${secs}s` : `${Math.round(secs / 60)} min`;
  const ok = j.exitCode === 0;
  const how = j.stopped ? "was stopped by Ninj" : j.exitCode == null ? "ended" : `finished with exit code ${j.exitCode}`;
  const notice = store.appendMessage(project.id, j.channel, {
    role: "notice", kind: ok ? "good" : "attention", from: "background",
    title: `Background job ${j.stopped ? "stopped" : ok ? "finished" : "ended"}: ${j.title}`,
    text: `It ${how} after ${took}. Log: \`${j.log}\``,
  });
  broadcast("message", { projectId: project.id, channel: j.channel, message: notice });
  if (j.stopped) return;
  // Wake the agent up so it can pick up where it left off and report back.
  const text = `[Agent Chat] Your background job "${j.title}" ${how} after ${took}.\n\nLog: ${j.log}\nLast lines:\n\`\`\`\n${jobs.tail(j) || "(no output)"}\n\`\`\`\n\nContinue the task from here and report the result to Ninj.`;
  const wake = store.appendMessage(project.id, j.channel, { role: "user", text, auto: true, label: "Job finished" });
  broadcast("message", { projectId: project.id, channel: j.channel, message: wake });
  runner.enqueue(project, j.channel, text);
});

const updater = new Updater({ appRoot });
const boot = Date.now();   // pages reload when this changes, so they never run against a newer server

// ---------- live events (Server-Sent Events) ----------
const clients = new Set();
function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(payload);
}
runner.on("message", (d) => broadcast("message", d));
runner.on("status", (d) => broadcast("status", d));
runner.on("busy", (d) => broadcast("busy", d));

// ---------- live boards ----------
// The agents edit board files directly, so the last board edit we saw a run make tells us who moved a card.
const lastEdit = new Map();
runner.on("message", ({ projectId, message: m }) => {
  if (m.role !== "activity" || !["Edit", "MultiEdit", "Write"].includes(m.tool)) return;
  const hit = m.text.match(/(?:boards\/([\w.-]+)|team\/board)\.md$/);
  if (hit) lastEdit.set(`${projectId}::${hit[1] || "main"}`, { agent: m.agent, at: Date.now() });
});
const boards = new Boards({
  getProjects: () => cfg.projects,
  whoEdited: (project, id) => {
    const e = lastEdit.get(`${project.id}::${id}`);
    if (!e || Date.now() - e.at > 60_000) return "An agent";
    return listChannels(project).find((c) => c.id === e.agent)?.name || e.agent;
  },
});
boards.on("change", ({ project, board, by, moves }) => {
  broadcast("board", { projectId: project.id, board });
  for (const m of moves.slice(0, 6)) {
    const message = store.appendMessage(project.id, LEAD_CHANNEL, { role: "move", by, board, taskId: m.id, title: m.title, status: m.status, added: m.added });
    broadcast("message", { projectId: project.id, channel: LEAD_CHANNEL, message });
  }
});
const boardView = (p, b) => ({
  projectId: p.id, team: p.name, id: b.id, name: b.name, path: b.path || p.path, archived: Boolean(b.archived),
  last: boardsOf(p).length === 1, open: boards.view(p, b.id).tasks.filter((t) => t.status !== "Done").length,
});

setInterval(() => { for (const res of clients) res.write(": ping\n\n"); }, 25000).unref();

// ---------- one-time approvals (in memory; they expire after 30 minutes) ----------
const approvals = new Map();
function approvalKey(projectId, channel, tool, action) {
  return JSON.stringify([projectId, channel, tool, action.trim()]);
}

// ---------- helpers ----------
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".webmanifest": "application/manifest+json" };

function send(res, code, body) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (c) => { data += c; if (data.length > 1_000_000) { reject(new Error("too large")); req.destroy(); } });
    req.on("end", () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error("invalid JSON")); } });
  });
}

function findProject(idOrName) {
  if (!idOrName) return null;
  if (idOrName === HR_ID) return hrProject();
  const s = safeName(idOrName);
  return cfg.projects.find((p) => p.id === idOrName || p.id === s || safeName(path.basename(p.path)) === s) || null;
}

function projectView(p) {
  return {
    id: p.id, name: p.name || path.basename(p.path), path: p.path, exists: fs.existsSync(p.path),
    archived: isArchived(p), noFolder: Boolean(p.noFolder),
    permissionMode: p.permissionMode || cfg.permissionMode,
  };
}

const isDir = (d) => fs.existsSync(d) && fs.statSync(d).isDirectory();
const httpError = (code, message) => Object.assign(new Error(message), { code });

// Push guard for git repos (local .git/hooks only, never committed).
function installGuard(dir) {
  if (!fs.existsSync(path.join(dir, ".git"))) return "not a git repo, so no push guard";
  try { execFileSync(process.execPath, [path.join(appRoot, "bin", "install-git-guard.mjs"), dir], { encoding: "utf8" }); return "push guard installed"; }
  catch (e) { return `push guard not installed: ${String(e.stderr || e.message).trim()}`; }
}

function checkTeamFolder(dir, self) {
  if (!isDir(dir)) throw httpError(400, `Folder not found: ${dir}`);
  if (cfg.projects.some((p) => p !== self && path.resolve(p.path) === path.resolve(dir))) throw httpError(409, "A team already works in that folder.");
}

// Without a folder yet, the team works in an empty one of its own under data/.
function createTeam({ name, dir, id, ...extra }) {
  if (!name) throw httpError(400, "A team name is required.");
  if (cfg.projects.some((p) => p.name.toLowerCase() === name.toLowerCase())) throw httpError(409, "A team with that name already exists.");
  if (dir) checkTeamFolder(dir);
  id = safeName(id || name);
  while (id === HR_ID || cfg.projects.some((p) => p.id === id) || teamDataExists(id)) id += "-2";
  const project = { id, name, path: dir || workspaceDir(id), ...(dir ? {} : { noFolder: true }), ...extra };
  if (!dir) fs.mkdirSync(project.path, { recursive: true });
  cfg.projects.push(project);
  teamDir(project);
  saveConfig(configFile, cfg);
  return { project, guard: installGuard(project.path) };
}

function teamBusy(project) {
  return listChannels(project).some((c) => {
    const st = runner.status(project.id, c.id);
    return st.running || st.queued || jobs.list(project.id, c.id).length;
  });
}

// New agents start with a short prompt so they work straight away; HR then writes the full one.
function askHrToFinish(project, starters) {
  for (const a of starters) {
    const text = `Write the full instructions for the new agent \`${a.id}\` on team ${project.name} (team id: \`${project.id}\`).\n\nWhat it does: ${a.description}\n\nIt already has a short starter prompt, so update it with \`hire --team ${project.id} --name ${a.id} --replace\`. Keep the instructions useful for other teams too, because Ninj can pick this agent for any team.`;
    const message = store.appendMessage(HR_ID, HR_ID, { role: "user", text, auto: true, label: "New agent" });
    broadcast("message", { projectId: HR_ID, channel: HR_ID, message });
    runner.enqueue(hrProject(), HR_ID, text);
  }
}

// @-mention fan-out (AC-004): route a team-channel message to each mentioned member's
// own channel, as if Ninj had typed it there, then post a notice in the team channel.
// `chans` is listChannels(project); `fan` is the parseMentions() result; `files` are the
// attachments on the original message (v1: the same files go to every mentioned member).
function fanOutMentions(project, chans, fan, files) {
  const byId = new Map(chans.map((c) => [c.id, c]));
  // Cleaned text with resolved mentions stripped; fall back to nothing-but-mentions case.
  const taskText = fan.cleaned || "Please look at the above.";
  const ready = files.length ? attachments.ready(project, files.map((m) => m.id)) : null;
  const names = [];
  for (const id of fan.targets) {
    const ch = byId.get(id);
    if (!ch) continue;
    names.push(ch.name);
    const msg = store.appendMessage(project.id, id, {
      role: "user", text: taskText, routedFrom: LEAD_CHANNEL,
      ...(files.length ? { attachments: files.map((m) => ({ id: m.id, name: m.name, size: m.size, kind: m.kind })) } : {}),
    });
    broadcast("message", { projectId: project.id, channel: id, message: msg });
    runner.enqueue(project, id, taskText, ready, files.map((m) => m.id));
  }
  const notice = store.appendMessage(project.id, LEAD_CHANNEL, {
    role: "notice", kind: "info", from: "routing",
    title: `Routed to ${names.join(", ")}`,
    text: `Sent to ${names.length > 1 ? "their channels" : "their channel"} — see ${names.length > 1 ? "them" : "it"} for progress.`,
  });
  broadcast("message", { projectId: project.id, channel: LEAD_CHANNEL, message: notice });
}

// Blocks other websites from driving your agents: only same-origin requests to localhost,
// and every write must carry the X-Agent-Chat header (which a cross-site form can't add).
function allowed(req) {
  const host = (req.headers.host || "").split(":")[0];
  const privateHost = (cfg.allowedHosts || []).includes(host);   // your own private address, see README "On your phone"
  if (!privateHost && !["127.0.0.1", "localhost"].includes(host)) return false;
  const origin = req.headers.origin;
  if (origin && !(privateHost ? origin === `https://${host}` : /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin))) return false;
  if (req.method !== "GET" && req.headers["x-agent-chat"] !== "1") return false;
  return true;
}

// ---------- routes ----------
async function api(req, res, url) {
  const parts = url.pathname.split("/").filter(Boolean).slice(1); // drop "api"

  if (req.method === "GET" && parts[0] === "events") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
    res.write(`retry: 2000\nevent: hello\ndata: {"boot":${boot}}\n\n`);
    clients.add(res);
    req.on("close", () => clients.delete(res));
    return;
  }

  if (parts[0] === "projects" && parts.length === 1) {
    if (req.method === "GET") return send(res, 200, cfg.projects.map(projectView));
    if (req.method === "POST") {
      const body = await readBody(req);
      const p = String(body.path || "").trim();
      if (!p || !fs.existsSync(p) || !fs.statSync(p).isDirectory()) return send(res, 400, { error: "That folder doesn't exist." });
      const name = String(body.name || path.basename(p)).trim();
      let id = safeName(name);
      while (cfg.projects.some((x) => x.id === id)) id += "-2";
      cfg.projects.push({ id, name, path: p });
      saveConfig(configFile, cfg);
      return send(res, 201, projectView(cfg.projects.at(-1)));
    }
  }

  if (req.method === "POST" && parts[0] === "notify") {
    const body = await readBody(req);
    const project = findProject(body.project) || cfg.projects[0];
    if (!project) return send(res, 404, { error: "No projects configured." });
    const channel = body.channel && /^[a-z0-9-]+$/i.test(body.channel) ? body.channel : LEAD_CHANNEL;
    const msg = {
      role: "notice",
      kind: ["good", "attention", "info"].includes(body.kind) ? body.kind : "info",
      title: String(body.title || "Update").slice(0, 200),
      text: String(body.text || "").slice(0, 20000),
      from: String(body.from || channel).slice(0, 40),
    };
    if (body.approval?.tool && body.approval?.action) {
      msg.approval = { tool: String(body.approval.tool), action: String(body.approval.action).slice(0, 5000) };
    }
    const message = store.appendMessage(project.id, channel, msg);
    broadcast("message", { projectId: project.id, channel, message });
    return send(res, 201, { ok: true });
  }

  if (parts[0] === "update") {
    if (req.method === "GET") return send(res, 200, await updater.status());
    if (req.method === "POST") {
      await updater.update();
      send(res, 200, { ok: true });
      return setTimeout(() => process.exit(RESTART_CODE), 300);
    }
  }

  if (req.method === "POST" && parts[0] === "pick-folder") {
    const body = await readBody(req);
    return send(res, 200, { path: await pickFolder(String(body.start || "")) });
  }

  // ---------- agents you can pick for a team ----------
  if (parts[0] === "agents" && parts.length === 1) {
    if (req.method === "GET") return send(res, 200, agentCatalogue(cfg.projects).map(({ file, ...a }) => a));
    if (req.method === "POST") {
      const body = await readBody(req);
      const role = String(body.role || "").replace(/\s+/g, " ").trim(), does = String(body.does || "").replace(/\s+/g, " ").trim();
      const id = slugifyName(role);
      if (!validAgentName(id)) return send(res, 400, { error: "Use a role name of 2 to 31 letters, such as Security Reviewer, that isn't one of the standard roles." });
      if (does.length < 10) return send(res, 400, { error: "Say what this agent does in a short sentence." });
      if (agentCatalogue(cfg.projects).some((a) => a.id === id)) return send(res, 409, { error: `${role} already exists. Pick it from the list.` });
      saveToLibrary(id, `---\nname: ${id}\ndescription: ${does}\nmodel: inherit\nstarter: true\n---\n\nYou are the ${role} on Ninj's agent team.\n\nYour job: ${does}\n\nRead the story or request you're given, do only the work that fits your role, and reply with a short summary that leads with the outcome. Never push to main, and never touch .env files, staging or production.\n`);
      const { file, ...agent } = agentCatalogue(cfg.projects).find((a) => a.id === id);
      return send(res, 201, agent);
    }
  }

  // ---------- teams, from the app ----------
  if (parts[0] === "teams" && req.method === "POST") {
    const body = await readBody(req);
    const ids = (Array.isArray(body.agents) ? body.agents : []).map(String);
    if (parts.length === 1) {
      const { project } = createTeam({ name: String(body.name || "").trim().slice(0, 60), dir: String(body.path || "").trim() });
      askHrToFinish(project, setTeamAgents(project, ids, cfg.projects));
      saveConfig(configFile, cfg);
      broadcast("teams", {});
      return send(res, 201, { id: project.id });
    }
    const project = cfg.projects.find((p) => p.id === parts[1]);
    if (!project) return send(res, 404, { error: "Unknown team." });
    if (parts[2] === "agents") {
      if (teamBusy(project)) return send(res, 409, { error: "The team is working. Change its agents when it's done, or stop it first." });
      askHrToFinish(project, setTeamAgents(project, ids, cfg.projects));
    } else if (parts[2] === "rename") {
      const name = String(body.name || "").trim().slice(0, 60);
      if (!name) return send(res, 400, { error: "A team name is required." });
      if (cfg.projects.some((p) => p !== project && p.name.toLowerCase() === name.toLowerCase())) return send(res, 409, { error: "A team with that name already exists." });
      for (const b of project.boards || []) if (b.name === project.name) b.name = name;
      project.name = name;
    } else if (parts[2] === "folder") {
      const dir = String(body.path || "").trim();
      checkTeamFolder(dir, project);
      if (teamBusy(project)) return send(res, 409, { error: "The team is working. Change its folder when it's done, or stop it first." });
      project.path = dir;
      delete project.noFolder;
      installGuard(dir);
    } else return send(res, 404, { error: "Not found." });
    saveConfig(configFile, cfg);
    broadcast("teams", {});
    return send(res, 200, { ok: true });
  }

  // ---------- boards ----------
  if (parts[0] === "boards") {
    if (parts.length === 1 && req.method === "GET") return send(res, 200, cfg.projects.flatMap((p) => boardsOf(p).map((b) => boardView(p, b))));
    const body = req.method === "POST" ? await readBody(req) : {};
    if (parts.length === 1) {
      const project = cfg.projects.find((p) => p.id === body.team);
      const name = String(body.name || "").trim().slice(0, 60), dir = String(body.path || "").trim();
      if (!project) return send(res, 400, { error: "Pick a team for this board." });
      if (!name) return send(res, 400, { error: "Give the project a name." });
      if (dir && !isDir(dir)) return send(res, 400, { error: `Folder not found: ${dir}` });
      const list = boardsOf(project);
      if (list.some((b) => b.name.toLowerCase() === name.toLowerCase())) return send(res, 409, { error: "This team already has a board with that name." });
      let id = safeName(name);
      while (id === "main" || list.some((b) => b.id === id) || fs.existsSync(boardFile(project, id))) id += "-2";
      project.boards = [...list, { id, name, ...(dir && path.resolve(dir) !== path.resolve(project.path) ? { path: dir } : {}) }];
      teamDir(project);
      if (dir) installGuard(dir);
      saveConfig(configFile, cfg);
      broadcast("teams", {});
      return send(res, 201, { projectId: project.id, id });
    }
    const project = cfg.projects.find((p) => p.id === parts[1]);
    const board = project && boardsOf(project).find((b) => b.id === parts[2]);
    if (!board) return send(res, 404, { error: "That board doesn't exist." });
    if (req.method === "GET") return send(res, 200, { ...boardView(project, board), ...boards.view(project, board.id) });

    const action = parts[3];
    const closing = action === "archive" || action === "delete";
    if (closing || action === "restore") {
      project.boards = boardsOf(project);
      const target = project.boards.find((b) => b.id === board.id);
      const endsTeam = closing && project.boards.every((b) => b === target || (action === "archive" && b.archived));
      if (endsTeam && teamBusy(project)) return send(res, 409, { error: "The team is still working. Stop it first." });
      if (action === "delete") {
        if (String(body.confirm || "").trim() !== target.name) return send(res, 400, { error: `Type ${target.name} to confirm.` });
        if (endsTeam) {
          deleteTeamData(project);
          cfg.projects = cfg.projects.filter((p) => p !== project);
        } else {
          boards.remove(project, target.id);
          project.boards = project.boards.filter((b) => b !== target);
        }
      } else if (action === "archive") target.archived = true;
      else delete target.archived;
      saveConfig(configFile, cfg);
      broadcast("teams", {});
      return send(res, 200, { ok: true, teamDeleted: action === "delete" && endsTeam });
    }
    if (board.archived) return send(res, 409, { error: "This board is archived. Restore it first." });
    if (action === "tasks") return send(res, 201, { id: boards.add(project, board.id, body.title, String(body.sprint || "")) });
    if (action === "move") boards.move(project, board.id, body, String(body.status));
    else if (action === "sprints") boards.addSprint(project, board.id, body);
    else if (action === "plan") boards.plan(project, board.id, String(body.key || ""), String(body.sprint || ""));
    else return send(res, 404, { error: "Not found." });
    return send(res, 200, { ok: true });
  }

  // ---------- HR: hire agents, create teams ----------
  if (parts[0] === "hr") {
    if (req.method === "GET" && parts[1] === "roster") {
      return send(res, 200, cfg.projects.map((p) => ({
        id: p.id, name: p.name, path: p.path,
        members: fs.existsSync(p.path) ? listChannels(p).filter((c) => c.agentArg).map((c) => ({ name: c.id, source: c.source, description: c.description })) : [],
      })));
    }
    if (req.method !== "POST") return send(res, 405, { error: "POST only" });
    const body = await readBody(req);

    if (parts[1] === "teams") {
      const name = String(body.name || "").trim();
      const dir = String(body.path || "").trim();
      const addDirs = (Array.isArray(body.addDirs) ? body.addDirs : []).map(String).filter((d) => fs.existsSync(d));
      const extra = (Array.isArray(body.blocked) ? body.blocked : []).map(String).filter((r) => { try { new RegExp(r); return true; } catch { return false; } });
      if (!dir) return send(res, 400, { error: "A project folder is required." });
      const { project, guard } = createTeam({
        name, dir, id: body.id, ...(addDirs.length ? { addDirs } : {}),
        ...(extra.length ? { guard: { extraBlocked: extra } } : {}), ...(body.noDefaultRoles ? { hiddenRoles: [...BUILTIN_ROLES] } : {}),
      });
      if (body.notes) { fs.mkdirSync(path.dirname(notesFile(project)), { recursive: true }); fs.writeFileSync(notesFile(project), String(body.notes), "utf8"); }
      broadcast("teams", {});
      return send(res, 201, { id: project.id, name, path: dir, guard });
    }

    if (parts[1] === "agents") {
      const project = findProject(body.team);
      if (!project || project.hr) return send(res, 404, { error: `Unknown team: ${body.team}` });
      const name = String(body.name || "").trim().toLowerCase();
      if (!validAgentName(name)) return send(res, 400, { error: "Agent name must be lowercase letters, digits and dashes (2-31 chars), and not a built-in role (ba, developer, qa, hr, scrum-master)." });
      const dir = path.join(crewDir(project, true), "agents");
      const file = path.join(dir, `${name}.md`);

      if (parts[2] === "remove") {
        if (!fs.existsSync(file)) return send(res, 404, { error: `${name} isn't a hired member of ${project.name}.` });
        const retired = path.join(crewDir(project), "retired");
        fs.mkdirSync(retired, { recursive: true });
        fs.renameSync(file, path.join(retired, `${name}-${new Date().toISOString().slice(0, 10)}.md`));
        broadcast("teams", {});
        return send(res, 200, { ok: true, retired: true });
      }

      const description = String(body.description || "").replace(/\s+/g, " ").trim();
      const prompt = String(body.prompt || "").trim();
      if (description.length < 10) return send(res, 400, { error: "Give the agent a description (when the Scrum Master should use it)." });
      if (prompt.length < 50) return send(res, 400, { error: "The agent's instructions are too short." });
      const model = ["sonnet", "opus", "haiku", "inherit"].includes(body.model) ? body.model : "inherit";
      const exists = fs.existsSync(file);
      if (exists && !body.replace) return send(res, 409, { error: `${name} already exists on ${project.name}. Pass replace to update it.` });
      const md = `---\nname: ${name}\ndescription: ${description.replace(/\n/g, " ")}\nmodel: ${model}\n---\n\n${prompt}\n`;
      fs.writeFileSync(file, md, "utf8");
      saveToLibrary(name, md);
      broadcast("teams", {});
      return send(res, exists ? 200 : 201, { team: project.id, name, subagent_type: `crew:${name}`, updated: exists });
    }

    if (parts[1] === "roles") {
      const project = findProject(body.team);
      if (!project || project.hr) return send(res, 404, { error: `Unknown team: ${body.team}` });
      const name = String(body.name || "").trim().toLowerCase();
      if (!BUILTIN_ROLES.includes(name)) return send(res, 400, { error: `"${name}" is not a built-in role. Valid values: ${BUILTIN_ROLES.join(", ")}.` });
      const action = String(body.action || "").trim();
      if (action === "hide") {
        project.hiddenRoles = [...new Set([...(project.hiddenRoles || []), name])];
      } else if (action === "show") {
        project.hiddenRoles = (project.hiddenRoles || []).filter((r) => r !== name);
        if (!project.hiddenRoles.length) delete project.hiddenRoles;
      } else {
        return send(res, 400, { error: 'action must be "hide" or "show".' });
      }
      saveConfig(configFile, cfg);
      broadcast("teams", {});
      return send(res, 200, { ok: true, hiddenRoles: project.hiddenRoles || [] });
    }

    if (parts[1] === "notes") {
      const project = findProject(body.team);
      if (!project || project.hr) return send(res, 404, { error: `Unknown team: ${body.team}` });
      const file = notesFile(project);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (body.mode === "append") fs.appendFileSync(file, `\n${String(body.notes || "")}\n`, "utf8");
      else fs.writeFileSync(file, String(body.notes || ""), "utf8");
      return send(res, 200, { ok: true, file });
    }
    return send(res, 404, { error: "Unknown HR action." });
  }

  // An agent starts a long-running job (bin/bg.mjs).
  if (req.method === "POST" && parts[0] === "jobs" && parts.length === 1) {
    const body = await readBody(req);
    const project = findProject(body.project);
    const channel = String(body.channel || LEAD_CHANNEL);
    const command = String(body.command || "").trim();
    if (!project || !command) return send(res, 400, { error: "project and command are required" });
    const reason = checkAction("Bash", { command }, project.guard?.extraBlocked || []);
    if (reason) return send(res, 403, { error: `${reason}: needs Ninj's approval. Run it in the foreground so the guard can ask him.` });
    const j = jobs.start(project, { channel, title: body.title, command, cwd: body.cwd });
    return send(res, 201, { id: j.id, title: j.title, log: j.log });
  }
  if (req.method === "POST" && parts[0] === "jobs" && parts[2] === "stop") {
    return send(res, jobs.stop(parts[1]) ? 200 : 404, { ok: true });
  }

  // Ninj clicked "Allow once" on a "Needs your permission" card.
  if (req.method === "POST" && parts[0] === "approvals" && parts.length === 1) {
    const body = await readBody(req);
    const project = findProject(body.project);
    const channel = String(body.channel || "");
    const notice = project && store.findMessage(project.id, channel, String(body.messageId || ""));
    if (!notice?.approval) return send(res, 404, { error: "That request wasn't found." });
    if (store.approvedIds(project.id).has(notice.id)) return send(res, 200, { ok: true, already: true });

    approvals.set(approvalKey(project.id, channel, notice.approval.tool, notice.approval.action), Date.now() + 30 * 60_000);
    store.markApproved(project.id, notice.id);
    broadcast("approved", { projectId: project.id, channel, messageId: notice.id });

    const text = `Approved once:\n\n\`\`\`\n${notice.approval.action}\n\`\`\`\n\nGo ahead and run exactly that now, then carry on with the task.`;
    const message = store.appendMessage(project.id, channel, { role: "user", text, auto: true });
    broadcast("message", { projectId: project.id, channel, message });
    runner.enqueue(project, channel, text);
    return send(res, 200, { ok: true });
  }

  // Called by the guard hook: is this exact action approved? (Each approval works once.)
  if (req.method === "POST" && parts[0] === "approvals" && parts[1] === "consume") {
    const body = await readBody(req);
    const project = findProject(body.project);
    if (!project) return send(res, 200, { approved: false });
    const key = approvalKey(project.id, String(body.channel || ""), String(body.tool || ""), String(body.action || ""));
    const until = approvals.get(key);
    const approved = Boolean(until && until > Date.now());
    approvals.delete(key);
    return send(res, 200, { approved });
  }

  if (parts[0] === "projects" && parts.length >= 2) {
    const project = findProject(parts[1]);
    if (!project) return send(res, 404, { error: "Unknown project." });

    if (parts[2] === "channels" && parts.length === 3 && req.method === "GET") {
      if (!fs.existsSync(project.path)) return send(res, 200, { channels: [], commands: [], missing: true });
      const channels = listChannels(project).map((c) => ({ ...c, ...runner.status(project.id, c.id), busy: runner.busyCount(project.id, c.id), busyProgress: runner.busyProgress(project.id, c.id), jobs: jobs.list(project.id, c.id).map(jobView) }));
      return send(res, 200, { channels, commands: listCommands(project) });
    }

    if (parts[2] === "work" && req.method === "GET") {
      return send(res, 200, listChannels(project).map((c) => ({ channel: c.id, ...runner.work(project.id, c.id) })));
    }

    if (parts[2] === "attachments" && parts[3] && req.method === "GET") {
      const m = attachments.get(project, parts[3]);
      if (!m || !fs.existsSync(m.file)) return send(res, 404, { error: "File not found." });
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(m.name)}`,
        "Content-Length": fs.statSync(m.file).size,
      });
      return fs.createReadStream(m.file).pipe(res);
    }

    if (parts[2] === "channels" && parts[3]) {
      const channel = parts[3];
      const known = fs.existsSync(project.path) && listChannels(project).some((c) => c.id === channel);
      if (!known) return send(res, 404, { error: "Unknown channel." });
      if (req.method === "POST" && !project.hr && isArchived(project)) return send(res, 409, { error: "This team is archived. Restore its board first." });
      const action = parts[4];

      if (action === "messages" && req.method === "GET") {
        const approved = store.approvedIds(project.id);
        const messages = store.readMessages(project.id, channel).map((m) => (approved.has(m.id) ? { ...m, approved: true } : m));
        return send(res, 200, { messages, ...runner.status(project.id, channel) });
      }
      if (action === "messages" && req.method === "POST") {
        const body = await readBody(req);
        const ids = (Array.isArray(body.attachments) ? body.attachments : []).map(String).slice(0, 20);
        const files = ids.map((id) => attachments.get(project, id)).filter(Boolean);
        let text = String(body.text || "").trim();
        if (!text && !files.length) return send(res, 400, { error: "Empty message." });
        if (!text) text = files.length > 1 ? "Please look at the attached files." : "Please look at the attached file.";
        const message = store.appendMessage(project.id, channel, {
          role: "user", text,
          ...(files.length ? { attachments: files.map((m) => ({ id: m.id, name: m.name, size: m.size, kind: m.kind })) } : {}),
        });
        broadcast("message", { projectId: project.id, channel, message });

        // @-mention fan-out (AC-004): in the team/lead channel only, a message that tags
        // real members routes to each member's own channel instead of running the Scrum
        // Master. No valid mention (or non-lead channel) falls through to the default path.
        const chans = listChannels(project);
        const leadCh = chans.find((c) => c.id === channel);
        const fan = leadCh?.kind === "lead" ? parseMentions(project, text) : { targets: [] };
        if (fan.targets.length) {
          fanOutMentions(project, chans, fan, files);
          return send(res, 201, { message });
        }

        runner.enqueue(project, channel, text, files.length ? attachments.ready(project, files.map((m) => m.id)) : null, files.map((m) => m.id));
        return send(res, 201, { message });
      }
      if (action === "uploads" && req.method === "POST") {
        const name = url.searchParams.get("name") || "file";
        const m = await attachments.save(project, name, req, MAX_UPLOAD);
        return send(res, 201, publicView(m));
      }
      if (action === "stop" && req.method === "POST") {
        runner.stop(project.id, channel);
        return send(res, 200, { ok: true });
      }
      if (action === "reset" && req.method === "POST") {
        if (runner.status(project.id, channel).running) return send(res, 409, { error: "Stop the current run first." });
        store.setSession(project.id, channel, null);
        const message = store.appendMessage(project.id, channel, { role: "system", text: "New conversation started. The agent won't remember earlier messages in this channel." });
        broadcast("message", { projectId: project.id, channel, message });
        return send(res, 200, { ok: true });
      }
    }
  }

  send(res, 404, { error: "Not found." });
}

function serveStatic(req, res, url) {
  const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
  const file = path.join(appRoot, "public", rel);
  if (!file.startsWith(path.join(appRoot, "public")) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); return res.end("Not found");
  }
  res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-cache" });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (!allowed(req)) { res.writeHead(403); return res.end("Forbidden"); }
  try {
    if (url.pathname.startsWith("/api/")) return await api(req, res, url);
    if (req.method === "GET") return serveStatic(req, res, url);
    res.writeHead(405); res.end();
  } catch (err) {
    send(res, Number.isInteger(err.code) ? err.code : 500, { error: err.message });
  }
});

if (process.argv.includes("--check")) process.exit(0);   // everything above loaded: see lib/updater.js

server.on("error", (err) => {
  if (err.code !== "EADDRINUSE") throw err;
  console.log(`Agent Chat is already running at http://127.0.0.1:${cfg.port}`);
  process.exit(0);
});

server.listen(cfg.port, "127.0.0.1", () => {
  // Pick up agent runs (and queued messages) that were going when Agent Chat last stopped.
  runner.resume(findProject, attachments);
  console.log(`Agent Chat running at http://127.0.0.1:${cfg.port}`);
  for (const p of cfg.projects) console.log(`  project: ${p.name || p.id}  ->  ${p.path}${fs.existsSync(p.path) ? "" : "  (folder not found)"}`);
});
