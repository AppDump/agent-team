// Projects come from config.json. Channels are discovered from each project's .claude folder:
//   - "scrum-master": the main Claude Code session (lead)
//   - one channel per .claude/agents/<name>.md
import fs from "node:fs";
import path from "node:path";
import { safeName } from "./store.js";

export const LEAD_CHANNEL = "scrum-master";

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
    description: "Main session. Runs the standup and coordinates the team.",
  }];
  const dir = path.join(project.path, ".claude", "agents");
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
      const { meta } = parseFrontmatter(fs.readFileSync(path.join(dir, f), "utf8"));
      const id = meta.name || f.replace(/\.md$/, "");
      if (!/^[a-z0-9][a-z0-9-]*$/i.test(id) || id === LEAD_CHANNEL) continue;
      channels.push({ id, name: prettyName(id), kind: "agent", description: meta.description || "" });
    }
  }
  return channels;
}

export function listCommands(project) {
  const dir = path.join(project.path, ".claude", "commands");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort().map((f) => {
    const { meta } = parseFrontmatter(fs.readFileSync(path.join(dir, f), "utf8"));
    return { name: f.replace(/\.md$/, ""), description: meta.description || "", hint: meta["argument-hint"] || "" };
  });
}

// "/standup auto" -> the command file's body with $ARGUMENTS filled in.
// Returns null when the text isn't a project command (it's then sent as-is).
export function expandCommand(project, text) {
  const m = text.trim().match(/^\/([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  const file = path.join(project.path, ".claude", "commands", `${m[1]}.md`);
  if (!fs.existsSync(file)) return null;
  const { body } = parseFrontmatter(fs.readFileSync(file, "utf8"));
  return body.replaceAll("$ARGUMENTS", (m[2] || "").trim());
}

function prettyName(id) {
  const special = { ba: "BA", qa: "QA", ux: "UX", dev: "Dev" };
  if (special[id.toLowerCase()]) return special[id.toLowerCase()];
  return id.split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
}
