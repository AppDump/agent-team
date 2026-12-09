// Projects come from config.json. Channels per project:
//   - "scrum-master": the main Claude Code session (lead)
//   - one channel per agent in Agent Chat's team plugin (team/agents/*.md)
//   - plus any agents the project has in its own .claude/agents/
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { safeName } from "./store.js";

export const LEAD_CHANNEL = "scrum-master";          // the team channel (#project)
export const LEAD_DIRECT = "scrum-master-direct";    // one-on-one with the Scrum Master
const APP_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
export const TEAM_ROOT = path.join(APP_ROOT, "team");             // the team plugin (agents + /standup)
const DATA_ROOT = path.join(APP_ROOT, "data");

// Where a project's board, stories, reports and standup logs live (outside the repo).
export function teamDir(project) {
  const dir = project.teamDir || path.join(DATA_ROOT, safeName(project.id), "team");
  for (const sub of ["", "stories", "reports", "standups"]) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  const board = path.join(dir, "board.md");
  if (!fs.existsSync(board)) fs.copyFileSync(path.join(TEAM_ROOT, "templates", "board.md"), board);
  return dir;
}

// Project-specific rules for the agents (conventions, URLs to avoid, ID style...).
export function notesFile(project) {
  return project.notesFile || path.join(DATA_ROOT, safeName(project.id), "notes.md");
}

export function loadConfig(appRoot) {
  const file = path.join(appRoot, "config.json");
  if (!fs.existsSync(file)) {
    fs.copyFileSync(path.join(appRoot, "config.example.json"), file);
  }
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  cfg.port ??= 4317;
  cfg.claudeCommand ??= "claude";
  cfg.permissionMode ??= "acceptEdits";
  cfg.extraArgs ??= [];
  cfg.projects ??= [];
  for (const p of cfg.projects) p.id ??= safeName(p.name || path.basename(p.path));
  return { cfg, file };
}

export function saveConfig(file, cfg) {
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n", "utf8");
}

export function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (kv) meta[kv[1]] = kv[2].replace(/^["']|["']$/g, "").trim();
  }
  return { meta, body: m[2] };
}

export function listChannels(project) {
  const channels = [{
    id: LEAD_CHANNEL,
    name: "Scrum Master",
    kind: "lead",
    description: "Drop tasks here. Runs the standup and coordinates the team.",
  }, {
    id: LEAD_DIRECT,
    name: "Scrum Master",
    kind: "agent",
    source: "lead",
    agentArg: null,          // same role as the team channel, its own one-on-one conversation
    description: "One-on-one with the Scrum Master: planning, priorities, questions about the board.",
  }];
  const add = (dir, source) => {
    if (!fs.existsSync(dir)) return;
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
      const { meta } = parseFrontmatter(fs.readFileSync(path.join(dir, f), "utf8"));
      const id = meta.name || f.replace(/\.md$/, "");
      if (!/^[a-z0-9][a-z0-9-]*$/i.test(id) || id.startsWith(LEAD_CHANNEL) || channels.some((c) => c.id === id)) continue;
      channels.push({
        id, name: prettyName(id), kind: "agent", source,
        agentArg: source === "team" ? `team:${id}` : id,
        description: meta.description || "",
      });
    }
  };
  add(path.join(TEAM_ROOT, "agents"), "team");
  add(path.join(project.path, ".claude", "agents"), "project");
  return channels;
}

export function listCommands(project) {
  const seen = new Set();
  const out = [];
  for (const [dir, source] of [[path.join(project.path, ".claude", "commands"), "project"], [path.join(TEAM_ROOT, "commands"), "team"]]) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
      const name = f.replace(/\.md$/, "");
      if (seen.has(name)) continue;
      seen.add(name);
      const { meta } = parseFrontmatter(fs.readFileSync(path.join(dir, f), "utf8"));
      out.push({ name, source, description: meta.description || "", hint: meta["argument-hint"] || "" });
    }
  }
  return out;
}

// "/standup auto" -> the command file's body with $ARGUMENTS filled in.
// Returns null when the text isn't a project command (it's then sent as-is).
export function expandCommand(project, text) {
  const m = text.trim().match(/^\/([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  const file = [path.join(project.path, ".claude", "commands", `${m[1]}.md`), path.join(TEAM_ROOT, "commands", `${m[1]}.md`)]
    .find((f) => fs.existsSync(f));
  if (!file) return null;
  const { body } = parseFrontmatter(fs.readFileSync(file, "utf8"));
  return body.replaceAll("$ARGUMENTS", (m[2] || "").trim());
}

function prettyName(id) {
  const special = { ba: "BA", qa: "QA", ux: "UX", dev: "Dev" };
  if (special[id.toLowerCase()]) return special[id.toLowerCase()];
  return id.split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
}
