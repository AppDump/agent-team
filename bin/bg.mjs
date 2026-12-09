#!/usr/bin/env node
// Start a long-running job through Agent Chat, for agents.
//   node "$AGENT_CHAT_BG" --title "Transcribing the call" --command "python scripts/x.py in.wav out.txt"
// Agent Chat runs it, shows it as "Background: <title>" with a spinner until it really finishes,
// then wakes you up with the exit code and the end of the output. You can end your turn right away.
const args = process.argv.slice(2);
const opt = {};
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith("--")) opt[args[i].slice(2)] = args[i + 1] !== undefined ? args[++i] : "";
}
if (!opt.command) {
  console.error('Usage: node "$AGENT_CHAT_BG" --title "<what it does>" --command "<bash command>" [--cwd <dir>]');
  process.exit(1);
}

const base = process.env.AGENT_CHAT_URL || "http://127.0.0.1:4317";
try {
  const r = await fetch(`${base}/api/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-Chat": "1" },
    body: JSON.stringify({
      project: process.env.AGENT_CHAT_PROJECT,
      channel: process.env.AGENT_CHAT_CHANNEL,
      title: opt.title || opt.command.slice(0, 80),
      command: opt.command,
      cwd: opt.cwd || process.cwd(),
    }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { console.error(`Not started: ${data.error || r.status}`); process.exit(2); }
  console.log(`Started background job ${data.id}: "${data.title}". Output: ${data.log}`);
  console.log("Agent Chat shows it as running and will message you when it finishes. You can end your turn now.");
} catch (e) {
  console.error(`Agent Chat not reachable (${e.message}). Run the command in the foreground instead.`);
  process.exit(2);
}
