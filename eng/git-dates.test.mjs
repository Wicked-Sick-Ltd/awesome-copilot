import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { getGitFileDate, getGitFileDates } from "./utils/git-dates.mjs";

function git(cwd, args) {
  const result = execFileSync("git", args, { cwd, encoding: "utf8" });
  return String(result ?? "");
}

test("git file dates pass paths as arguments and do not invoke a shell", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-dates-"));
  git(root, ["init", "-q"]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "user.name", "Git Dates Test"]);
  git(root, ["config", "core.quotePath", "false"]);

  const spacedDir = path.join(root, "my docs");
  fs.mkdirSync(spacedDir);
  const shellName = "$(touch pwned).md";
  fs.writeFileSync(path.join(spacedDir, shellName), "hello\n");
  git(root, ["add", "--", "my docs"]);
  git(root, ["commit", "-q", "-m", "add"]);

  const relativePath = path.join("my docs", shellName);
  const single = getGitFileDate(relativePath, root);
  assert.match(single, /^\d{4}-\d{2}-\d{2}T/);

  const dates = getGitFileDates(["my docs"], root);
  assert.match(dates.get(relativePath.split(path.sep).join("/")), /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(fs.existsSync(path.join(root, "pwned")), false);
  assert.equal(fs.existsSync(path.join(spacedDir, "pwned")), false);
  assert.equal(fs.existsSync(path.join(process.cwd(), "pwned")), false);
});
