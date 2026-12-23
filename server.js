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
import { loadConfig, saveConfig, listChannels, listCommands, LEAD_CHANNEL, HR_ID, hrProject, crewDir, notesFile, validAgentName, BUILTIN_ROLES, parseMentions, parseBoard, boardFile } from "./lib/projects.js";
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

// ---------- live events (Server-Sent Events) ----------
const clients = new Set();
function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(payload);
}
runner.on("message", (d) => broadcast("message", d));
runner.on("status", (d) => broadcast("status", d));
runner.on("busy", (d) => broadcast("busy", d));
setInterval(() => { for (const res of clients) res.write(": ping\n\n"); }, 25000).unref();

// ---------- one-time approvals (in memory; they expire after 30 minutes) ----------
const approvals = new Map();
function approvalKey(projectId, channel, tool, action) {
  return JSON.stringify([projectId, channel, tool, action.trim()]);
}

// ---------- helpers ----------
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };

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
    permissionMode: p.permissionMode || cfg.permissionMode,
  };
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
  if (!["127.0.0.1", "localhost"].includes(host)) return false;
  const origin = req.headers.origin;
  if (origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) return false;
  if (req.method !== "GET" && req.headers["x-agent-chat"] !== "1") return false;
  return true;
}

// ---------- routes ----------
async function api(req, res, url) {
  const parts = url.pathname.split("/").filter(Boolean).slice(1); // drop "api"

  if (req.method === "GET" && parts[0] === "events") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
    res.write("retry: 2000\n\n");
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
      if (!name) return send(res, 400, { error: "A team name is required." });
      if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return send(res, 400, { error: `Folder not found: ${dir}` });
      if (cfg.projects.some((p) => path.resolve(p.path) === path.resolve(dir))) return send(res, 409, { error: "A team already works in that folder." });
      let id = safeName(body.id || name);
      if (id === HR_ID) id = `${id}-team`;
      while (cfg.projects.some((p) => p.id === id)) id += "-2";
      const addDirs = (Array.isArray(body.addDirs) ? body.addDirs : []).map(String).filter((d) => fs.existsSync(d));
      const project = { id, name, path: dir, ...(addDirs.length ? { addDirs } : {}) };
      const extra = (Array.isArray(body.blocked) ? body.blocked : []).map(String).filter((r) => { try { new RegExp(r); return true; } catch { return false; } });
      if (extra.length) project.guard = { extraBlocked: extra };
      if (body.noDefaultRoles) project.hiddenRoles = [...BUILTIN_ROLES];
      cfg.projects.push(project);
      saveConfig(configFile, cfg);
      if (body.notes) { fs.mkdirSync(path.dirname(notesFile(project)), { recursive: true }); fs.writeFileSync(notesFile(project), String(body.notes), "utf8"); }
      // Push guard for git repos (local .git/hooks only, never committed).
      let guard = "not a git repo, so no push guard";
      if (fs.existsSync(path.join(dir, ".git"))) {
        try { execFileSync(process.execPath, [path.join(appRoot, "bin", "install-git-guard.mjs"), dir], { encoding: "utf8" }); guard = "push guard installed"; }
        catch (e) { guard = `push guard not installed: ${String(e.stderr || e.message).trim()}`; }
      }
      broadcast("teams", {});
      return send(res, 201, { id, name, path: dir, guard });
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

    // AC-005: read-only task board for this team (data/<team>/team/board.md). Missing file
    // or a team without a board (e.g. HR) returns an empty board, never a 500.
    if (parts[2] === "board" && parts.length === 3 && req.method === "GET") {
      let md = "";
      try { md = fs.readFileSync(boardFile(project), "utf8"); } catch {}
      return send(res, 200, parseBoard(md));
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
    send(res, 500, { error: err.message });
  }
});

// Pick up agent runs (and queued messages) that were going when Agent Chat last stopped.
runner.resume(findProject, attachments);

server.listen(cfg.port, "127.0.0.1", () => {
  console.log(`Agent Chat running at http://127.0.0.1:${cfg.port}`);
  for (const p of cfg.projects) console.log(`  project: ${p.name || p.id}  ->  ${p.path}${fs.existsSync(p.path) ? "" : "  (folder not found)"}`);
});
