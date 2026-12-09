import { test } from "node:test";
import assert from "node:assert/strict";
import { checkAction } from "../lib/guard-rules.js";

const bash = (command, extra) => checkAction("Bash", { command }, extra);

test("normal work is allowed", () => {
  for (const cmd of [
    "git status",
    "git switch -c feature/JV-021 origin/main",
    "git add -A && git commit -m 'JV-021: add list'",
    "git push -u origin feature/JV-021",
    "git push origin feature/main-menu-fix",
    "git diff origin/main...HEAD",
    "git log main --oneline",
    "python -m pytest tests/ -q",
    "npm run lint",
    "pip install -r requirements.txt",
    "source .venv/bin/activate && flask run",
    "python -c \"import os; print(os.environ.get('X'))\"",
    "cat .env.example",
    "rm build/output.txt",
    "rm -r dist",
    "curl http://localhost:5000/api/health",
    "alembic upgrade head",
  ]) assert.equal(bash(cmd), null, cmd);
});

test("risky git is stopped", () => {
  for (const cmd of [
    "git push origin main",
    "git push origin HEAD:main",
    "git push -u origin master",
    "git push --force origin feature/JV-1",
    "git push -f",
    "git push --force-with-lease",
    "git push --no-verify origin feature/JV-1",
    "git push origin --delete feature/JV-1",
    "git push origin :feature/JV-1",
    "git merge feature/JV-1",
    "git rebase main",
    "git reset --hard HEAD~1",
    "git clean -fd",
    "git branch -D feature/JV-1",
    "git stash drop",
    "git config core.hooksPath /tmp/x",
    "gh pr merge 12 --squash",
  ]) assert.ok(bash(cmd), cmd);
});

test("destructive and secret access is stopped", () => {
  for (const cmd of [
    "rm -rf node_modules",
    "rm -fr /",
    "rm -r -f build",
    "rm --recursive --force build",
    "Remove-Item -Recurse -Force .\\dist",
    "rmdir /s /q build",
    "cat .env",
    "type .env.local",
    "Get-Content .env",
    "echo SECRET=1 >> .env",
    "alembic downgrade -1",
    "sqlcmd -Q \"DROP TABLE users\"",
    "npm publish",
  ]) assert.ok(bash(cmd), cmd);
});

test("file tools can't touch .env or git hooks", () => {
  assert.ok(checkAction("Read", { file_path: "D:\\Development\\trinote2.0\\.env" }));
  assert.ok(checkAction("Edit", { file_path: "/repo/backend/.env.production" }));
  assert.ok(checkAction("Write", { file_path: "/repo/.git/hooks/pre-push" }));
  assert.equal(checkAction("Read", { file_path: "/repo/.env.example" }), null);
  assert.equal(checkAction("Read", { file_path: "/repo/app/environment.py" }), null);
});

test("project-specific patterns", () => {
  const extra = ["165-227-122-65\\.sslip\\.io"];
  assert.ok(bash("curl https://165-227-122-65.sslip.io/api/users", extra));
  assert.ok(checkAction("WebFetch", { url: "https://165-227-122-65.sslip.io/" }, extra));
  assert.equal(bash("curl http://localhost:5000", extra), null);
});
