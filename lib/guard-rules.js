// Rules for actions that always need Ninj's OK, even in "bypass everything" mode.
// Returns a reason string when an action must be stopped, or null when it may run.
// Projects can add their own patterns in config.json -> projects[].guard.extraBlocked.

const BASH_RULES = [
  [/\bgit\s+push\b[^\n;&|]*\s(--force(-with-lease)?|-f)\b/, "force push"],
  [/\bgit\s+push\b[^\n;&|]*\s--no-verify\b/, "push that skips the pre-push guard"],
  [/\bgit\s+push\b[^\n;&|]*\s(--delete|-d)\b/, "deleting a remote branch"],
  [/\bgit\s+push\b[^\n;&|]*\s:[\w./-]+/, "deleting a remote branch"],
  [/\bgit\s+push\b[^\n;&|]*(\s|:)(main|master)\b/, "pushing to main/master"],
  [/\bgit\s+merge\b/, "merging branches"],
  [/\bgit\s+rebase\b/, "rebasing (rewrites history)"],
  [/\bgit\s+reset\s+[^\n;&|]*--hard\b/, "hard reset (discards work)"],
  [/\bgit\s+clean\b[^\n;&|]*\s-[a-z]*f/, "git clean (deletes untracked files)"],
  [/\bgit\s+branch\s+[^\n;&|]*-D\b/, "force-deleting a branch"],
  [/\bgit\s+stash\s+(drop|clear)\b/, "dropping stashed work"],
  [/\bgit\s+config\b[^\n;&|]*core\.hooksPath/, "changing the git hooks path"],
  [/\.git[\\/]+hooks\b/, "touching git hooks"],
  [/\bgh\s+pr\s+merge\b/, "merging a pull request"],
  [/\bgh\s+(repo\s+delete|release\s+(create|delete))\b/, "GitHub repo/release change"],
  [/\brm\b(?=[^\n;&|]*\s-(-recursive|[a-zA-Z]*[rR]))(?=[^\n;&|]*\s-(-force|[a-zA-Z]*f))/, "recursive force delete (rm -rf)"],
  [/\bRemove-Item\b[^\n;&|]*-Recurse/i, "recursive delete"],
  [/\b(rmdir|rd)\s+\/s\b/i, "recursive delete"],
  [/\balembic\s+downgrade\b/, "database downgrade"],
  [/\bdrop\s+(database|table|schema)\b/i, "dropping database objects"],
  [/\btruncate\s+table\b/i, "truncating a table"],
  [/\bnpm\s+publish\b|\btwine\s+upload\b|\bdotnet\s+nuget\s+push\b/, "publishing a package"],
  [/(^|[\s"'=\/\\])\.env(?!\.(example|sample|template)\b)(\.[\w-]+)?(?=$|[\s"'\/\\;|&)])/, "reading or changing a .env file (secrets)"],
  [/\/api\/boards\/[^\s"']+\/(delete|archive)\b/, "decommissioning a board"],
  [/\b(shutdown|Restart-Computer|Stop-Computer)\b/i, "shutting down the computer"],
];

const SECRET_FILE = /(^|[\\/])\.env(?!\.(example|sample|template)$)(\.[\w-]+)?$/;

export function checkAction(toolName, input = {}, extraBlocked = []) {
  const extras = extraBlocked.map((p) => [new RegExp(p, "i"), `matches a blocked pattern for this project (${p})`]);

  if (toolName === "Bash" || toolName === "PowerShell") {
    const cmd = String(input.command || "");
    for (const [re, reason] of [...BASH_RULES, ...extras]) if (re.test(cmd)) return reason;
    return null;
  }

  const file = String(input.file_path || input.notebook_path || input.path || "");
  if (file) {
    if (SECRET_FILE.test(file)) return "reading or changing a .env file (secrets)";
    if (/[\\/]\.git[\\/]hooks([\\/]|$)/.test(file)) return "touching git hooks";
  }

  if (toolName === "WebFetch") {
    const url = String(input.url || "");
    for (const [re, reason] of extras) if (re.test(url)) return reason;
  }
  return null;
}

// What we show Ninj and use as the approval key.
export function actionSummary(toolName, input = {}) {
  if (toolName === "Bash" || toolName === "PowerShell") return String(input.command || "").trim();
  return `${toolName} ${input.file_path || input.notebook_path || input.path || input.url || ""}`.trim();
}
