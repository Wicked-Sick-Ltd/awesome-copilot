import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as yaml from "js-yaml";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const guard = "github.repository == 'github/awesome-copilot'";

function frontmatter(markdown) {
  const match = markdown.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(match, "pr-quality-signal.md is missing frontmatter");
  return yaml.load(match[1]);
}

test("PR quality signal stays upstream-only in this fork", () => {
  const source = frontmatter(
    fs.readFileSync(path.join(repoRoot, ".github/workflows/pr-quality-signal.md"), "utf8")
  );
  assert.equal(source.if, guard);
  assert.equal(source.jobs?.agent?.if, guard);

  const lock = yaml.load(
    fs.readFileSync(path.join(repoRoot, ".github/workflows/pr-quality-signal.lock.yml"), "utf8")
  );
  const jobs = lock.jobs;
  for (const name of ["pre_activation", "activation", "agent"]) {
    assert.match(
      String(jobs[name].if),
      /github\.repository == 'github\/awesome-copilot'/,
      `${name} must skip unless the runtime repository is github/awesome-copilot`
    );
  }
  // The agent job's if replaces success(). Keep the compiler's credit guard and
  // the repository guard together, or this fork can still check out the PR.
  assert.match(
    String(jobs.agent.if),
    /\(needs\.activation\.outputs\.daily_ai_credits_exceeded != 'true'\) && \(github\.repository == 'github\/awesome-copilot'\)/
  );

  // These jobs replace the implicit success() check. They must still stop
  // when the agent job is skipped, which is what the repository guard does here.
  for (const name of ["detection", "conclusion", "safe_outputs"]) {
    assert.match(String(jobs[name].if), /needs\.agent\.result != 'skipped'/, name);
    assert.ok(jobs[name].needs, `${name} must depend on earlier jobs`);
  }
  const agentNeeds = Array.isArray(jobs.agent.needs) ? jobs.agent.needs : [jobs.agent.needs];
  assert.ok(agentNeeds.includes("activation"));
});
