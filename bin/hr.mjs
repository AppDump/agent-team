#!/usr/bin/env node
// HR's tools for changing the company: who's on which team, and which teams exist.
//
//   node "$AGENT_CHAT_HR" roster
//   node "$AGENT_CHAT_HR" hire   --team trinote --name ux-designer --description "..." --prompt-file ux.md [--model sonnet] [--replace]
//   node "$AGENT_CHAT_HR" retire --team trinote --name ux-designer
//   node "$AGENT_CHAT_HR" create-team --name "Intelliforia" --path "C:\Work\intelliforia" [--add-dir "C:\Work\docs"] [--notes-file notes.md] [--block "staging\.example\.com"]
//   node "$AGENT_CHAT_HR" notes  --team trinote --file notes.md [--append]
import fs from "node:fs";

const [cmd, ...rest] = process.argv.slice(2);
const opt = {};
const multi = { "add-dir": [], block: [] };
for (let i = 0; i < rest.length; i++) {
  if (!rest[i].startsWith("--")) continue;
  const k = rest[i].slice(2);
  const v = rest[i + 1] && !rest[i + 1].startsWith("--") ? rest[++i] : "true";
  if (k in multi) multi[k].push(v); else opt[k] = v;
}
const read = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { fail(`Can't read file: ${f}`); } };
function fail(msg) { console.error(msg); process.exit(1); }

const base = process.env.AGENT_CHAT_URL || "http://127.0.0.1:4317";
async function call(method, route, body) {
  const r = await fetch(`${base}/api/hr/${route}`, {
    method, headers: { "Content-Type": "application/json", "X-Agent-Chat": "1" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) fail(`Failed: ${data.error || r.status}`);
  return data;
}

switch (cmd) {
  case "roster": {
    for (const t of await call("GET", "roster")) {
      console.log(`${t.name} (team id: ${t.id}) - ${t.path}`);
      for (const m of t.members) console.log(`  - ${m.name} [${m.source}]: ${m.description}`);
    }
    break;
  }
  case "hire": {
    if (!opt.team || !opt.name || !opt["prompt-file"]) fail("hire needs --team, --name, --description and --prompt-file");
    const d = await call("POST", "agents", {
      team: opt.team, name: opt.name, description: opt.description, prompt: read(opt["prompt-file"]),
      model: opt.model, replace: opt.replace === "true",
    });
    console.log(`${d.updated ? "Updated" : "Hired"} ${d.name} on team ${d.team} (subagent_type ${d.subagent_type}). It now shows in the sidebar.`);
    break;
  }
  case "retire": {
    if (!opt.team || !opt.name) fail("retire needs --team and --name");
    await call("POST", "agents/remove", { team: opt.team, name: opt.name });
    console.log(`Retired ${opt.name} from ${opt.team} (its definition is kept in the team's crew/retired folder).`);
    break;
  }
  case "create-team": {
    if (!opt.name || !opt.path) fail("create-team needs --name and --path");
    const d = await call("POST", "teams", {
      name: opt.name, path: opt.path, addDirs: multi["add-dir"], blocked: multi.block,
      notes: opt["notes-file"] ? read(opt["notes-file"]) : undefined,
    });
    console.log(`Created team ${d.name} (id ${d.id}) for ${d.path}; ${d.guard}. It now shows in the sidebar with Scrum Master, BA, Developer and QA.`);
    break;
  }
  case "notes": {
    if (!opt.team || !opt.file) fail("notes needs --team and --file");
    const d = await call("POST", "notes", { team: opt.team, notes: read(opt.file), mode: opt.append === "true" ? "append" : "replace" });
    console.log(`Saved project notes: ${d.file}`);
    break;
  }
  default:
    fail("Commands: roster | hire | retire | create-team | notes");
}
