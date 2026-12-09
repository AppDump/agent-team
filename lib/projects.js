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

// HR: a company-level agent (not part of any team) that hires agents and creates teams.
export const HR_ID = "hr";
export function hrProject() {
  const dir = path.join(DATA_ROOT, HR_ID, "workspace");
  fs.mkdirSync(dir, { recursive: true });
  return { id: HR_ID, name: "HR", path: dir, hr: true };
}

// Agents hired for one team only (by HR). A small Claude Code plugin per team, outside the repo:
//   data/<team>/crew/.claude-plugin/plugin.json + agents/<name>.md   -> subagent_type "crew:<name>"
export function crewDir(project, create = false) {
  const dir = path.join(DATA_ROOT, safeName(project.id), "crew");
  if (create) {
    fs.mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true });
    fs.mkdirSync(path.join(dir, "agents"), { recursive: true });
    const manifest = path.join(dir, ".claude-plugin", "plugin.json");
    if (!fs.existsSync(manifest)) {
      fs.writeFileSync(manifest, JSON.stringify({ name: "crew", version: "0.1.0", description: `Agents hired for ${project.name || project.id}` }, null, 2));
    }
  }
  return dir;
}

export const RESERVED_AGENT_NAMES = ["ba", "developer", "qa", "hr", "scrum-master", "scrum-master-direct", "claude", "general-purpose", "explore", "plan"];

// Built-in roles that can be hidden per team via project.hiddenRoles in config.json.
export const BUILTIN_ROLES = ["scrum-master", "scrum-master-direct", "ba", "developer", "qa"];
export function validAgentName(name) {
  return /^[a-z][a-z0-9-]{1,30}$/.test(name) && !RESERVED_AGENT_NAMES.includes(name);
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
  if (project.hr) {
    return [{
      id: HR_ID, name: "HR", kind: "agent", source: "hr", agentArg: null,
      description: "Hires agents for a team, or sets up a new team for a project.",
    }];
  }
  const hidden = new Set(Array.isArray(project.hiddenRoles) ? project.hiddenRoles : []);
  const channels = [];
  if (!hidden.has(LEAD_CHANNEL)) {
    channels.push({
      id: LEAD_CHANNEL,
      name: "Scrum Master",
      kind: "lead",
      description: "Drop tasks here. Runs the standup and coordinates the team.",
    });
  }
  if (!hidden.has(LEAD_DIRECT)) {
    channels.push({
      id: LEAD_DIRECT,
      name: "Scrum Master",
      kind: "agent",
      source: "lead",
      agentArg: null,          // same role as the team channel, its own one-on-one conversation
      description: "One-on-one with the Scrum Master: planning, priorities, questions about the board.",
    });
  }
  const add = (dir, source) => {
    if (!fs.existsSync(dir)) return;
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
      const { meta } = parseFrontmatter(fs.readFileSync(path.join(dir, f), "utf8"));
      const id = meta.name || f.replace(/\.md$/, "");
      if (!/^[a-z0-9][a-z0-9-]*$/i.test(id) || id.startsWith(LEAD_CHANNEL) || channels.some((c) => c.id === id)) continue;
      if (hidden.has(id)) continue;
      channels.push({
        id, name: prettyName(id), kind: "agent", source,
        agentArg: source === "team" ? `team:${id}` : source === "crew" ? `crew:${id}` : id,
        description: meta.description || "",
      });
    }
  };
  add(path.join(TEAM_ROOT, "agents"), "team");
  add(path.join(crewDir(project), "agents"), "crew");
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
  const special = { ba: "BA", qa: "QA", ux: "UX", ui: "UI", dev: "Dev", hr: "HR", devops: "DevOps", sre: "SRE", pm: "PM", api: "API", db: "DB", seo: "SEO" };
  return id.split("-").map((w) => special[w.toLowerCase()] || w[0].toUpperCase() + w.slice(1)).join(" ");
}

// Real team/crew/project members only: the agents the Scrum Master coordinates.
// Not the lead channel, not the Scrum Master one-on-one (source "lead"), not HR.
export function isTeamMember(ch) {
  return ch?.kind === "agent" && (ch.source === "team" || ch.source === "crew" || ch.source === "project");
}

// The team name to show beside a member's name ("Trinote" for "BA (Trinote)"),
// or "" for channels that shouldn't carry a team suffix. Display-only.
export function memberTeamLabel(project, ch) {
  return isTeamMember(ch) && project?.name ? project.name : "";
}

// "BA" -> "BA (Trinote)" for members; unchanged for everyone else.
export function displayMemberName(project, ch) {
  const team = memberTeamLabel(project, ch);
  return team ? `${ch.name} (${team})` : (ch?.name || "");
}

// localStorage key for a sidebar group's collapsed state, keyed by project id.
export function groupCollapseKey(projectId) {
  return `ac.collapsed::${projectId}`;
}

// Is this sidebar group collapsed? Default is expanded (false), so a group is
// collapsed only when its stored flag reads exactly "1". `read` is a function
// that returns the stored string for a key (e.g. localStorage.getItem), which
// keeps this pure and testable without a browser.
export function isGroupCollapsed(read, projectId) {
  return read(groupCollapseKey(projectId)) === "1";
}
