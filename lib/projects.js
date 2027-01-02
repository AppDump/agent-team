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
  for (const b of boardsOf(project)) {
    const file = boardFile(project, b.id);
    if (fs.existsSync(file)) continue;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(path.join(TEAM_ROOT, "templates", "board.md"), file);
  }
  return dir;
}

// A team can have several boards. Until one is added, it has just "main", named after the team.
export function boardsOf(project) {
  return project.boards || [{ id: "main", name: project.name || project.id }];
}
export const isArchived = (project) => boardsOf(project).every((b) => b.archived);

// Path to a board's markdown file WITHOUT side effects (unlike teamDir, which creates it).
export function boardFile(project, boardId = "main") {
  const dir = project.teamDir || path.join(DATA_ROOT, safeName(project.id), "team");
  return boardId === "main" ? path.join(dir, "board.md") : path.join(dir, "boards", `${safeName(boardId)}.md`);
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
  return l.trim().replace(/^\|/, "").replace(/\|\s*$/, "").split(/(?<!\\)\|/).map((c) => c.trim());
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
  let section = null;                                 // the "## Sprint 2 ..." heading we're under, if any
  let header = null;                                  // persists across prose so orphan rows reuse the last header
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      const text = cleanStatus(h[2]), sprint = text.match(/^(sprint\s+\d[\w.]*)\W*(.*)$/i);
      if (sprint) section = { level: h[1].length, name: sprint[1], note: sprint[2] };
      else if (section && h[1].length <= section.level) section = null;
    }
    if (!isTableRow(line)) continue;
    if (isSeparatorRow(line)) continue;
    if (lines[i + 1] && isSeparatorRow(lines[i + 1])) { header = headerIndex(tableCells(line)); continue; }
    if (!header) continue;                            // a row before any header: ignore
    const cells = tableCells(line);
    const get = (idx) => (idx >= 0 ? (cells[idx] ?? "").trim().replace(/\\\|/g, "|") : "");
    const id = get(header.id), title = get(header.title);
    if (!id && !title) continue;                      // separator/noise row
    const { status, statusText } = normalizeStatus(header.status >= 0 ? get(header.status) : "");
    const task = { id, title, status, statusText, line: i };
    if (section) { task.sprint = section.name; if (section.note) task.sprintNote = section.note; }
    for (const extra of ["owner", "branch", "notes", "delivery"]) {
      const v = get(header[extra]);
      if (v) task[extra] = v;
    }
    tasks.push(task);
    columns[status].push(task);
  }
  return { tasks, columns };
}

// Move a task: rewrite only its status cell, so the rest of the file stays as the agents wrote it.
// Details after the status ("Ready for Ninj — PR #12") are kept. Returns null if the task isn't there.
export function setTaskStatus(markdown, { line, id, title }, status) {
  const { tasks } = parseBoard(markdown);
  const same = (t) => (id ? t.id === id : !t.id && t.title === title);
  const task = tasks.find((t) => t.line === line && same(t)) || tasks.find(same);
  if (!task) return null;
  const lines = String(markdown).split("\n");
  let header;
  for (let i = task.line; i > 0; i--) if (isSeparatorRow(lines[i]) && isTableRow(lines[i - 1])) { header = headerIndex(tableCells(lines[i - 1])); break; }
  if (!header || header.status < 0) return null;
  const row = lines[task.line], bars = [...row.matchAll(/(?<!\\)\|/g)].map((m) => m.index);
  const from = bars[header.status] + 1, to = bars[header.status + 1];
  if (!from || to === undefined) return null;
  const old = row.slice(from, to).trim();
  const alias = STATUS_ALIASES.find(([a, canon]) => canon === task.status && old.toLowerCase().includes(a))?.[0];
  const rest = alias ? old.slice(old.toLowerCase().indexOf(alias) + alias.length).replace(/^[*_~`]+/, "") : "";
  const detail = /^\s*[—–\-:(,]/.test(rest) ? rest : !old || cleanStatus(old).toLowerCase() === alias ? "" : ` (was: ${old})`;
  lines[task.line] = `${row.slice(0, from)} ${status}${detail} ${row.slice(to)}`;
  return lines.join("\n");
}

const cell = (s) => String(s || "").replace(/\s+/g, " ").trim().replace(/(?<!\\)\|/g, "\\|");

// Add a Backlog row to the board's first table outside a sprint section (a new Backlog table if there is none).
export function appendTask(markdown, { title, prefix }) {
  const lines = String(markdown || "").split("\n");
  const tables = [];
  let sprintLevel = 0;
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i].trimEnd().match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      if (/^sprint\s+\d/i.test(cleanStatus(h[2]))) sprintLevel = h[1].length;
      else if (h[1].length <= sprintLevel) sprintLevel = 0;
    }
    if (!isTableRow(lines[i]) || !lines[i + 1] || !isSeparatorRow(lines[i + 1])) continue;
    const names = tableCells(lines[i]), at = headerIndex(names);
    if (at.status < 0 || at.title < 0) continue;
    let end = i + 1;
    while (lines[end + 1] && isTableRow(lines[end + 1])) end++;
    tables.push({ names, at, end, sprint: sprintLevel > 0 });
  }
  const ids = parseBoard(markdown).tasks.map((t) => t.id.match(/^([A-Za-z]+)-(\d+)$/)).filter(Boolean);
  const pre = ids.at(-1)?.[1] || prefix || "S";
  const mine = ids.filter((m) => m[1] === pre);
  const width = mine.at(-1)?.[2].length || 3;
  const id = `${pre}-${String(Math.max(0, ...mine.map((m) => Number(m[2]))) + 1).padStart(width, "0")}`;
  const t = tables.find((x) => !x.sprint);
  const eol = lines[0]?.endsWith("\r") ? "\r" : "";
  if (!t) {
    lines.push("## Backlog" + eol, eol, "| ID | Title | Status | Owner | Branch | Notes |" + eol, "|---|---|---|---|---|---|" + eol, `| ${id} | ${cell(title)} | Backlog |  |  |  |${eol}`, "");
  } else {
    const row = t.names.map((_, i) => (i === t.at.id ? id : i === t.at.title ? cell(title) : i === t.at.status ? "Backlog" : ""));
    lines.splice(t.end + 1, 0, `| ${row.join(" | ")} |${eol}`);
  }
  return { id, markdown: lines.join("\n") };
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

// Every hired agent is also kept here, so it can be picked for other teams (and outlives its team).
export const libraryFile = (name) => path.join(DATA_ROOT, "_library", `${safeName(name)}.md`);
export function saveToLibrary(name, text) {
  fs.mkdirSync(path.dirname(libraryFile(name)), { recursive: true });
  fs.writeFileSync(libraryFile(name), text, "utf8");
}

const ROLE_BLURBS = {
  "scrum-master": "Takes your tasks and coordinates the team",
  ba: "Writes stories and acceptance criteria",
  developer: "Builds the change on a feature branch",
  qa: "Tests each change before it reaches you",
};

// Agents you can put on a team: the standard roles, plus everyone ever hired.
export function agentCatalogue(projects) {
  const out = Object.entries(ROLE_BLURBS).map(([id, description]) => ({ id, name: prettyName(id), description }));
  for (const dir of [path.dirname(libraryFile("x")), ...projects.map((p) => path.join(crewDir(p), "agents"))]) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
      const file = path.join(dir, f), { meta } = parseFrontmatter(fs.readFileSync(file, "utf8"));
      const id = meta.name || f.slice(0, -3);
      if (!out.some((a) => a.id === id)) out.push({ id, name: prettyName(id), description: meta.description || "", file });
    }
  }
  return out;
}

// Make a team's members match `ids`. The Scrum Master always stays: it runs the team channel.
// Returns the added agents that only have starter instructions, so HR can write the real ones.
export function setTeamAgents(project, ids, projects) {
  const want = new Set([...ids, LEAD_CHANNEL]);
  const now = listChannels(project);
  const fromRepo = now.filter((c) => c.source === "project").map((c) => c.id);
  const hidden = new Set(project.hiddenRoles || []);
  for (const id of [LEAD_CHANNEL, "ba", "developer", "qa", ...fromRepo, ...[...hidden].filter((h) => h !== LEAD_DIRECT)]) want.has(id) ? hidden.delete(id) : hidden.add(id);
  const dir = path.join(crewDir(project, true), "agents");
  for (const c of now.filter((c) => c.source === "crew" && !want.has(c.id))) {
    const file = path.join(dir, `${c.id}.md`), retired = path.join(crewDir(project), "retired");
    if (!fs.existsSync(libraryFile(c.id))) saveToLibrary(c.id, fs.readFileSync(file, "utf8"));
    fs.mkdirSync(retired, { recursive: true });
    fs.renameSync(file, path.join(retired, `${c.id}-${new Date().toISOString().slice(0, 10)}.md`));
  }
  const starters = [];
  for (const a of agentCatalogue(projects)) {
    if (!a.file || !want.has(a.id) || now.some((c) => c.id === a.id) || hidden.has(a.id)) continue;
    const text = fs.readFileSync(a.file, "utf8");
    fs.writeFileSync(path.join(dir, `${a.id}.md`), text, "utf8");
    if (parseFrontmatter(text).meta.starter) starters.push(a);
  }
  if (hidden.size) project.hiddenRoles = [...hidden]; else delete project.hiddenRoles;
  return starters;
}

// Remove everything Agent Chat holds for a team. Never touches the project's own folder.
export function deleteTeamData(project) {
  for (const c of listChannels(project).filter((c) => c.source === "crew")) {
    if (!fs.existsSync(libraryFile(c.id))) saveToLibrary(c.id, fs.readFileSync(path.join(crewDir(project), "agents", `${c.id}.md`), "utf8"));
  }
  const dir = path.join(DATA_ROOT, safeName(project.id));
  if (path.dirname(dir) !== DATA_ROOT || project.hr || [HR_ID, "_library"].includes(path.basename(dir))) throw new Error("Refusing to delete that folder.");
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}
export const workspaceDir = (id) => path.join(DATA_ROOT, safeName(id), "workspace");
export const teamDataExists = (id) => fs.existsSync(path.join(DATA_ROOT, safeName(id)));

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
  for (const p of cfg.projects) { p.name ||= path.basename(p.path); p.id ??= safeName(p.name); }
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
