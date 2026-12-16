#!/usr/bin/env node
// Claude Code PreToolUse hook, added by Agent Chat to every run.
// It stops risky actions, posts a "Needs your permission" card to the chat with an
// "Allow once" button, and lets the action through when Ninj has approved it.
import { checkAction, actionSummary } from "../lib/guard-rules.js";

const BASE = process.env.AGENT_CHAT_URL || "http://127.0.0.1:4317";
const PROJECT = process.env.AGENT_CHAT_PROJECT || "";
const CHANNEL = process.env.AGENT_CHAT_CHANNEL || "scrum-master";
const HEADERS = { "Content-Type": "application/json", "X-Agent-Chat": "1" };

let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;

let input;
try { input = JSON.parse(raw); } catch { process.exit(0); }

const tool = input.tool_name || "";
const toolInput = input.tool_input || {};

// Claude Code's own background mode outlives the run: the chat would show the agent as idle
// and nothing would wake it up. Long jobs go through Agent Chat instead, which tracks them.
if (toolInput.run_in_background === true) {
  process.stderr.write(
    "Agent Chat: don't use run_in_background. For a job that takes longer than a few minutes, start it with " +
    'node "$AGENT_CHAT_BG" --title "<what it does>" --command "<the command>". Agent Chat shows it as running ' +
    "until it really finishes and then wakes you up with the result, so you can end your turn. " +
    "Anything shorter: run it in the foreground (timeout up to 600000 ms)."
  );
  process.exit(2);
}

let extra = [];
try { extra = JSON.parse(process.env.AGENT_CHAT_GUARD_EXTRA || "[]"); } catch {}

const reason = checkAction(tool, toolInput, extra);
if (!reason) process.exit(0);

const action = actionSummary(tool, toolInput);

// Already approved once by Ninj? Then let it run (the approval is used up).
try {
  const r = await fetch(`${BASE}/api/approvals/consume`, {
    method: "POST", headers: HEADERS,
    body: JSON.stringify({ project: PROJECT, channel: CHANNEL, tool, action }),
  });
  if (r.ok && (await r.json()).approved) process.exit(0);
} catch { /* app not reachable: stay safe and block */ }

try {
  await fetch(`${BASE}/api/notify`, {
    method: "POST", headers: HEADERS,
    body: JSON.stringify({
      project: PROJECT, channel: CHANNEL, kind: "attention",
      title: "Needs your permission",
      text: `The ${CHANNEL} agent wants to do something that needs your OK: **${reason}**.\n\n\`\`\`\n${action.slice(0, 1500)}\n\`\`\``,
      approval: { tool, action },
    }),
  });
} catch {}

process.stderr.write(
  `Blocked by Agent Chat guard: ${reason}. Ninj has been notified with an "Allow once" button. ` +
  `Do not try a workaround for this action. Continue with any other work you can do, and mention in your ` +
  `final reply that this step is waiting for Ninj's approval.`
);
process.exit(2);
