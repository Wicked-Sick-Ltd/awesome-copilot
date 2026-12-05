import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliDir = path.join(root, "skills/eval-driven-dev/resources/skills-cli");

function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  assert.ok(match, `not a version: ${version}`);
  return match.slice(1, 4).map(Number);
}

function atLeast(version, minimum) {
  const left = parseVersion(version);
  const right = parseVersion(minimum);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index];
  }
  return true;
}

test("eval-driven-dev skills-cli lockfile resolves tar to a patched 8.x", async () => {
  const manifest = JSON.parse(await readFile(path.join(cliDir, "package.json"), "utf8"));
  const lock = JSON.parse(await readFile(path.join(cliDir, "package-lock.json"), "utf8"));

  assert.equal(manifest.dependencies.skills, "1.8.1");
  assert.equal(atLeast(manifest.overrides.tar, "8.0.2"), true);
  assert.equal(parseVersion(manifest.overrides.tar)[0], 8);

  const resolved = [];
  for (const [name, pkg] of Object.entries(lock.packages)) {
    if (name === "node_modules/tar" || name.endsWith("/node_modules/tar")) {
      resolved.push(pkg.version);
    }
  }

  assert.deepEqual(resolved, [manifest.overrides.tar]);
  assert.equal(atLeast(resolved[0], "8.0.2"), true);
  assert.equal(lock.packages["node_modules/skills"].version, "1.8.1");
});
