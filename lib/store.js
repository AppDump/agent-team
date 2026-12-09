// File-based storage: one JSONL file per channel, plus sessions.json per project.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    fs.mkdirSync(dataDir, { recursive: true });
  }

  #projectDir(projectId) {
    const dir = path.join(this.dataDir, safeName(projectId));
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  #channelFile(projectId, channel) {
    return path.join(this.#projectDir(projectId), `${safeName(channel)}.jsonl`);
  }

  appendMessage(projectId, channel, msg) {
    const full = {
      id: `${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
      ts: new Date().toISOString(),
      ...msg,
    };
    fs.appendFileSync(this.#channelFile(projectId, channel), JSON.stringify(full) + "\n", "utf8");
    return full;
  }

  readMessages(projectId, channel, limit = 400) {
    const file = this.#channelFile(projectId, channel);
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    const out = [];
    for (const line of lines.slice(-limit)) {
      try { out.push(JSON.parse(line)); } catch { /* skip a corrupt line */ }
    }
    return out;
  }

  #approvedFile(projectId) {
    return path.join(this.#projectDir(projectId), "approved.json");
  }

  approvedIds(projectId) {
    try { return new Set(JSON.parse(fs.readFileSync(this.#approvedFile(projectId), "utf8"))); }
    catch { return new Set(); }
  }

  markApproved(projectId, messageId) {
    const ids = this.approvedIds(projectId);
    ids.add(messageId);
    fs.writeFileSync(this.#approvedFile(projectId), JSON.stringify([...ids].slice(-500)), "utf8");
  }

  findMessage(projectId, channel, messageId) {
    return this.readMessages(projectId, channel, 2000).find((m) => m.id === messageId) || null;
  }

  #sessionsFile(projectId) {
    return path.join(this.#projectDir(projectId), "sessions.json");
  }

  #readSessions(projectId) {
    try { return JSON.parse(fs.readFileSync(this.#sessionsFile(projectId), "utf8")); }
    catch { return {}; }
  }

  getSession(projectId, channel) {
    return this.#readSessions(projectId)[channel] || null;
  }

  setSession(projectId, channel, sessionId) {
    const all = this.#readSessions(projectId);
    if (sessionId) all[channel] = sessionId; else delete all[channel];
    fs.writeFileSync(this.#sessionsFile(projectId), JSON.stringify(all, null, 2), "utf8");
  }
}

export function safeName(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "x";
}
