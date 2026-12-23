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

// Path to a team's board.md WITHOUT side effects (unlike teamDir, which creates it).
// Read-only: the task board view never writes under data/.
export function boardFile(project) {
  const dir = project.teamDir || path.join(DATA_ROOT, safeName(project.id), "team");
  return path.join(dir, "board.md");
}

// ---------- AC-005: task board parser ----------
// Canonical sprint flow (column order), plus "Other" for anything unrecognized.
export const BOARD_COLUMNS = ["Backlog", "Refining", "Ready", "In Dev", "In QA", "Ready for Ninj", "Done", "Blocked", "Other"];

// Status aliases -> canonical column. Matched by word-boundary prefix on the cleaned,
// lower-cased status cell, so "Ready for Ninj — PR #2229" and "MERGED to main (#2194)"
// still resolve. Order matters: longer/more-specific prefixes come first ("ready for
// ninj" before "ready"). Anything that matches nothing lands in "Other" (never dropped).
const STATUS_ALIASES = [
  ["ready for ninj", "Ready for Ninj"],
  ["backlog", "Backlog"],
  ["refining", "Refining"], ["refine", "Refining"],
  ["in dev", "In Dev"], ["indev", "In Dev"], ["in development", "In Dev"], ["in progress", "In Dev"],
  ["in qa", "In QA"], ["qa", "In QA"], ["testing", "In QA"],
  ["ready", "Ready"],
  ["done", "Done"], ["merged", "Done"], ["complete", "Done"], ["completed", "Done"], ["shipped", "Done"],
  ["blocked", "Blocked"],
];

// Strip emoji/symbols, markdown emphasis and extra whitespace, keeping the readable text.
function cleanStatus(raw) {
  return String(raw || "")
    .replace(/[\u2190-\u27BF\u2B00-\u2BFF\uFE00-\uFE0F\u{1F000}-\u{1FAFF}]/gu, "") // arrows, symbols, emoji, variation selectors
    .replace(/[*_~`]/g, "")                                                        // markdown emphasis
    .replace(/\s+/g, " ")
    .trim();
}

// -> { status: <canonical>, statusText: <cleaned original> }. statusText keeps the real
// wording so the UI can show what an "Other" status actually said.
export function normalizeStatus(raw) {
  const statusText = cleanStatus(raw);
  const low = statusText.toLowerCase();
  for (const [alias, canon] of STATUS_ALIASES) {
    if (low === alias) return { status: canon, statusText };
    if (low.startsWith(alias)) {
      const next = low[alias.length];                 // boundary: end of string or a non-letter
      if (!next || /[^a-z]/.test(next)) return { status: canon, statusText };
    }
  }
  return { status: "Other", statusText };
}

const isTableRow = (l) => /^\s*\|/.test(l);
function tableCells(l) {
  return l.trim().replace(/^\|/, "").replace(/\|\s*$/, "").split("|").map((c) => c.trim());
}
const isSeparatorRow = (l) => isTableRow(l) && tableCells(l).every((c) => /^:?-{1,}:?$/.test(c));

// Map a header row's cell names to column indexes, anchored by NAME (case-insensitive),
// because column layouts vary across teams. Extra columns pass through by name.
function headerIndex(names) {
  const lower = names.map((n) => n.toLowerCase());
  const at = (name) => lower.indexOf(name);
  return { id: at("id"), title: at("title"), status: at("status"), owner: at("owner"), branch: at("branch"), notes: at("notes"), delivery: at("delivery") };
}

// Parse every markdown table in a board.md. Pure, no I/O.
// Returns { tasks: [{ id, title, status, statusText, owner?, branch?, notes?, delivery? }],
//           columns: { <canonical>: [tasks] } } with columns in BOARD_COLUMNS order.
export function parseBoard(markdown) {
  const columns = {};
  for (const c of BOARD_COLUMNS) columns[c] = [];
  const tasks = [];
  const lines = String(markdown || "").split(/\r?\n/);
  let header = null;                                  // persists across prose so orphan rows reuse the last header
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!isTableRow(line)) continue;
    if (isSeparatorRow(line)) continue;
    if (lines[i + 1] && isSeparatorRow(lines[i + 1])) { header = headerIndex(tableCells(line)); continue; }
    if (!header) continue;                            // a row before any header: ignore
    const cells = tableCells(line);
    const get = (idx) => (idx >= 0 ? (cells[idx] ?? "").trim() : "");
    const id = get(header.id), title = get(header.title);
    if (!id && !title) continue;                      // separator/noise row
    const { status, statusText } = normalizeStatus(header.status >= 0 ? get(header.status) : "");
    const task = { id, title, status, statusText };
    for (const extra of ["owner", "branch", "notes", "delivery"]) {
      const v = get(header[extra]);
      if (v) task[extra] = v;
    }
    tasks.push(task);
    columns[status].push(task);
  }
  return { tasks, columns };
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

// Slugify a member's display name the same way its channel id reads:
// "Senior Developer" -> "senior-developer". Used so "@senior-developer" can match
// a member whose id differs from a space-joined name.
export function slugifyName(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Parse @mentions in a TEAM-channel message and decide the fan-out.
// Pure: no I/O beyond listChannels(project) (which only reads channel metadata).
//
// A mention is `@<token>` (token = letters/digits/hyphen) at a word boundary — the
// start of the string or preceded by whitespace/punctuation — so emails and code like
// "a@b.com" or "arr@[0]" aren't matched. A token resolves to a member when it equals
// (case-insensitive) a member channel id or the slugified member name. Members are the
// real team/crew/project agents (isTeamMember); the Scrum Master and HR are never targets.
//
// Returns { targets, cleaned }:
//   - targets: de-duplicated member channel ids, in first-seen order. Empty when the
//     message has no valid member mention (caller then runs the Scrum Master as today).
//   - cleaned: the original text with the resolved @mentions removed and whitespace
//     collapsed. Unknown @tokens are left intact. Empty-after-clean is left to the caller
//     (it falls back to the original text).
export function parseMentions(project, text) {
  const src = String(text || "");
  const members = listChannels(project).filter(isTeamMember);
  const byToken = new Map();            // lower-cased id / name-slug -> channel id
  for (const ch of members) {
    byToken.set(ch.id.toLowerCase(), ch.id);
    const slug = slugifyName(ch.name);
    if (slug) byToken.set(slug, ch.id);
  }

  const targets = [];
  const seen = new Set();
  // (^|[^A-Za-z0-9_@]) = word boundary that also rejects a leading "@" (so "a@b" isn't a
  // mention) and "_" (part of an identifier). The token is captured in group 2.
  const re = /(^|[^A-Za-z0-9_@])@([A-Za-z0-9][A-Za-z0-9-]*)/g;
  const cleaned = src.replace(re, (whole, pre, token) => {
    const id = byToken.get(token.toLowerCase());
    if (!id) return whole;             // unknown token: leave the text as-is
    if (!seen.has(id)) { seen.add(id); targets.push(id); }
    return pre;                        // drop "@token", keep the boundary char
  });

  return { targets, cleaned: cleaned.replace(/\s+/g, " ").trim() };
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
