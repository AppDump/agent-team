#!/usr/bin/env node
// Post a card into Agent Chat. Agents call it like:
//   node "$AGENT_CHAT_NOTIFY" --kind attention --title "JV-023 needs you" --text "Should jobs run by default? (a) yes (b) no"
// Options: --title  --text  --kind info|good|attention  --channel <id>  --project <id>
const args = process.argv.slice(2);
const opt = {};
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith("--")) opt[args[i].slice(2)] = args[i + 1] && !args[i + 1].startsWith("--") ? args[++i] : "true";
}

const base = process.env.AGENT_CHAT_URL || "http://127.0.0.1:4317";
const body = {
  project: opt.project || process.env.AGENT_CHAT_PROJECT,
  channel: opt.channel || process.env.AGENT_CHAT_CHANNEL || "scrum-master",
  from: process.env.AGENT_CHAT_CHANNEL || "agent",
  kind: opt.kind || "info",
  title: opt.title || "Update",
  text: (opt.text || "").replace(/\\n/g, "\n"),
};

try {
  const r = await fetch(`${base}/api/notify`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-Chat": "1" },
    body: JSON.stringify(body),
  });
  console.log(r.ok ? `notify: sent "${body.title}"` : `notify: failed (${r.status})`);
} catch (e) {
  console.log(`notify: Agent Chat not reachable (${e.message})`);
}
