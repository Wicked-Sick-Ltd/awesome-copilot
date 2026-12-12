/**
 * The Microsoft Learn skill lockfiles must resolve cross-spawn to 7.1.2.
 *
 * 7.0.6 is GHSA-ghv9-86vm-4v8m (critical). 7.1.0 still carries GHSA-w3gc-668g-rf8f.
 * @modelcontextprotocol/sdk depends on cross-spawn ^7.0.5, so the lockfile is
 * what selects the patched release.
 *
 * Run: node --test eng/microsoft-learn-cross-spawn.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

const repoRoot = path.resolve(import.meta.dirname, "..");
const REQUIRED_VERSION = "7.1.2";
const REQUIRED_TARBALL = "https://registry.npmjs.org/cross-spawn/-/cross-spawn-7.1.2.tgz";
const REQUIRED_INTEGRITY = "sha512-8BPK2r+sKWC8sDinRwLwrFMq2lXTBBwzYYEB9LiCznfMurOi4FOvQflq3XOLGG+HPdMSVpe+k/s96+AtDEOgPg==";
const REQUIRED_FILES = [
  "skills/microsoft-code-reference/scripts/package-lock.json",
  "skills/microsoft-docs/scripts/package-lock.json",
  "skills/microsoft-skill-creator/scripts/package-lock.json",
];

function microsoftLockfiles() {
  const listed = execFileSync("git", ["ls-files"], { cwd: repoRoot, encoding: "utf8" });
  return listed
    .split("\n")
    .filter((line) => /skills\/microsoft-.*(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(line))
    .sort();
}

function crossSpawnEntries(lock) {
  return Object.entries(lock.packages || {}).filter(([location]) =>
    location === "node_modules/cross-spawn" || location.endsWith("/node_modules/cross-spawn")
  );
}

test("every Microsoft skill lockfile resolves cross-spawn to 7.1.2", () => {
  const files = microsoftLockfiles();
  for (const required of REQUIRED_FILES) {
    assert.ok(files.includes(required), `missing ${required}`);
  }
  assert.deepEqual(files, [...REQUIRED_FILES].sort());

  for (const relative of files) {
    assert.ok(relative.endsWith("package-lock.json"), `${relative} is not an npm lockfile`);
    const text = fs.readFileSync(path.join(repoRoot, relative), "utf8");
    const lock = JSON.parse(text);
    const entries = crossSpawnEntries(lock);
    assert.ok(entries.length > 0, `${relative} does not resolve cross-spawn`);
    for (const [location, meta] of entries) {
      assert.equal(meta.version, REQUIRED_VERSION, `${relative} ${location} is ${meta.version}`);
      assert.equal(meta.resolved, REQUIRED_TARBALL, `${relative} ${location} tarball`);
      assert.equal(meta.integrity, REQUIRED_INTEGRITY, `${relative} ${location} integrity`);
    }
    assert.equal(text.includes("cross-spawn-7.0.6"), false, `${relative} still records 7.0.6`);
    assert.equal(text.includes("cross-spawn-7.1.0"), false, `${relative} still records 7.1.0`);
    assert.equal(text.includes("cross-spawn-7.1.1"), false, `${relative} still records 7.1.1`);
  }
});
