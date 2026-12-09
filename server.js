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
import { loadConfig, saveConfig, listChannels, listCommands, LEAD_CHANNEL } from "./lib/projects.js";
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
  const s = safeName(idOrName);
  return cfg.projects.find((p) => p.id === idOrName || p.id === s || safeName(path.basename(p.path)) === s) || null;
}

function projectView(p) {
  return {
    id: p.id, name: p.name || path.basename(p.path), path: p.path, exists: fs.existsSync(p.path),
    permissionMode: p.permissionMode || cfg.permissionMode,
  };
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
        runner.enqueue(project, channel, text, files.length ? attachments.ready(project, files.map((m) => m.id)) : null);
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

server.listen(cfg.port, "127.0.0.1", () => {
  console.log(`Agent Chat running at http://127.0.0.1:${cfg.port}`);
  for (const p of cfg.projects) console.log(`  project: ${p.name || p.id}  ->  ${p.path}${fs.existsSync(p.path) ? "" : "  (folder not found)"}`);
});
