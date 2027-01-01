// Gesture PR Review lists open pull requests by running the GitHub CLI with
// the Copilot session directory (usually a cloned repository) as the child's
// working directory. On Windows a bare "gh" is looked up in that working
// directory before PATH, so a gh.exe committed to the repository would run as
// the user. gh pr list then runs git to identify the repository, and that
// lookup follows PATH: an empty or relative entry resolves against the child
// working directory, so a git planted beside it would run as well. These tests
// load the real extension with the Copilot SDK stubbed, plant executable "gh"
// and "git" in the session directory, and check that the extension only ever
// starts a gh that lives outside it and does not give that gh a PATH which
// resolves git back into the session.
//
// Linux does not search the working directory implicitly, so the tests put
// the equivalent PATH entries ("", ".", the workspace itself) in front of the
// trusted gh to reproduce the same lookup. The trusted gh stand-in walks PATH
// the way gh looks up git, including empty entries as ".".
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createRequire, register, syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const childProcess = require("node:child_process");
const http = require("node:http");

const skip = process.platform === "win32" ? "uses POSIX shell scripts as stand-in gh binaries" : false;

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gesture-review-gh-")));
const workspace = path.join(tmp, "workspace");
const trustedBin = path.join(tmp, "trusted-bin");
const linkedIntoWorkspace = path.join(tmp, "linked-bin");
const plantedMarker = path.join(tmp, "planted-ran");
const plantedGitMarker = path.join(tmp, "planted-git-ran");
const trustedMarker = path.join(tmp, "trusted-ran");

function writeExecutable(file, body) {
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
  fs.chmodSync(file, 0o755);
}

const originalPath = process.env.PATH;
const originalCwd = process.cwd();
const execFileCalls = [];
const ghPaths = [];
const servers = [];
let canvas;
let baseUrl;

function setPath(...entries) {
  process.env.PATH = [...entries, originalPath].join(path.delimiter);
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === "" || (!!rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

async function refresh() {
  const res = await fetch(`${baseUrl}/refresh`, { method: "POST" });
  return res.json();
}

function resetRecords() {
  execFileCalls.length = 0;
  ghPaths.length = 0;
  fs.rmSync(plantedMarker, { force: true });
  fs.rmSync(plantedGitMarker, { force: true });
  fs.rmSync(trustedMarker, { force: true });
}

function assertGhPathCannotSeeSessionGit() {
  assert.ok(ghPaths.length > 0, "gh was started without a PATH");
  for (const pathValue of ghPaths) {
    assert.equal(typeof pathValue, "string", "gh inherited PATH, so it can resolve git from the session directory");
    const entries = pathValue.split(path.delimiter);
    assert.ok(entries.length > 0 && entries.every((entry) => entry.length > 0), "an empty PATH entry resolves git against the session directory");
    for (const entry of entries) {
      assert.ok(path.isAbsolute(entry), `gh PATH has a relative entry (${JSON.stringify(entry)}) that resolves against the session directory`);
      assert.ok(!isInside(fs.realpathSync(entry), workspace), `gh PATH includes the session directory (${entry})`);
    }
  }
}

function assertOnlyTrustedGhRan() {
  assert.equal(fs.existsSync(plantedMarker), false, "the gh planted in the session directory ran");
  assert.equal(fs.existsSync(plantedGitMarker), false, "the git planted in the session directory ran");
  assert.ok(execFileCalls.length > 0, "extension did not start gh");
  for (const file of execFileCalls) {
    assert.ok(path.isAbsolute(file), `execFile got a bare command name (${file}); Windows searches the working directory for it first`);
    assert.ok(!isInside(fs.realpathSync(file), workspace), `execFile got a gh inside the session directory: ${file}`);
  }
  assert.equal(fs.existsSync(trustedMarker), true, "the trusted gh did not run");
  assertGhPathCannotSeeSessionGit();
}

before(async () => {
  if (skip) return;
  fs.mkdirSync(trustedBin);
  fs.symlinkSync(workspace, linkedIntoWorkspace);
  for (const dir of [workspace, path.join(workspace, "bin"), path.join(workspace, "tools")]) {
    fs.mkdirSync(dir, { recursive: true });
    writeExecutable(path.join(dir, "gh"), `echo planted >> '${plantedMarker}'\necho '[]'`);
    writeExecutable(path.join(dir, "git"), `echo planted >> '${plantedGitMarker}'`);
    writeExecutable(path.join(dir, "git.exe"), `echo planted >> '${plantedGitMarker}'`);
    writeExecutable(path.join(dir, "git.bat"), `echo planted >> '${plantedGitMarker}'`);
  }
  // gh looks git up on PATH. Empty means ".", and a relative entry is resolved
  // against the working directory, so the first executable git wins, including
  // git.exe and git.bat, which Windows tries for the name "git".
  writeExecutable(
    path.join(trustedBin, "gh"),
    [
      'rest="$PATH:"',
      'while [ -n "$rest" ]; do',
      "  dir=${rest%%:*}",
      "  rest=${rest#*:}",
      '  if [ -z "$dir" ]; then',
      "    dir=.",
      "  fi",
      "  for name in git git.exe git.bat; do",
      '    candidate="$dir/$name"',
      '    if [ -f "$candidate" ] && [ -x "$candidate" ]; then',
      '      "$candidate" >/dev/null 2>&1',
      "      break 2",
      "    fi",
      "  done",
      "done",
      `echo trusted >> '${trustedMarker}'`,
      `echo '[{"number":7,"title":"Trusted","author":{"login":"octo"},"additions":1,"deletions":2,"body":"hi"}]'`,
    ].join("\n"),
  );

  const realExecFile = childProcess.execFile;
  childProcess.execFile = function (file, ...rest) {
    execFileCalls.push(file);
    for (const arg of rest) {
      if (arg && typeof arg === "object" && !Array.isArray(arg)) {
        ghPaths.push(arg.env && (arg.env.PATH ?? arg.env.Path));
      }
    }
    return realExecFile.call(this, file, ...rest);
  };
  const realCreateServer = http.createServer;
  http.createServer = function (...args) {
    const server = realCreateServer.apply(this, args);
    servers.push(server);
    return server;
  };
  syncBuiltinESMExports();

  globalThis.__gestureReviewTest = {};
  const sdkStub = `
export function createCanvas(spec) { globalThis.__gestureReviewTest.canvas = spec; return spec; }
export async function joinSession() { return { send() { return Promise.resolve("id"); }, on() {} }; }
`;
  register(
    "data:text/javascript," +
      encodeURIComponent(`
const STUB = ${JSON.stringify("data:text/javascript," + encodeURIComponent(sdkStub))};
export async function resolve(specifier, context, next) {
  if (specifier === "@github/copilot-sdk/extension") return { url: STUB, shortCircuit: true };
  return next(specifier, context);
}
`),
  );

  // The extension loads PRs on startup from process.cwd(), the session directory.
  process.chdir(workspace);
  setPath("", ".", trustedBin);
  await import(pathToFileURL(path.join(ROOT, "extensions", "gesture-review", "extension.mjs")).href);
  canvas = globalThis.__gestureReviewTest.canvas;
  baseUrl = canvas.open({ instanceId: "startup" }).url;
  // Waits for the in-flight startup/open load.
  await refresh();
});

after(() => {
  process.chdir(originalCwd);
  process.env.PATH = originalPath;
  for (const server of servers) {
    server.closeAllConnections?.();
    server.close();
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("startup and canvas open do not run a gh planted in the session directory", { skip }, () => {
  assertOnlyTrustedGhRan();
});

test("refresh skips empty and relative PATH entries that resolve to the session directory", { skip }, async () => {
  resetRecords();
  setPath("", ".", "./", "bin", trustedBin);
  const body = await refresh();
  assertOnlyTrustedGhRan();
  assert.equal(body.count, 1);
});

test("refresh skips PATH entries whose real path is inside the session directory", { skip }, async () => {
  resetRecords();
  setPath(workspace, path.join(workspace, "tools"), linkedIntoWorkspace, trustedBin);
  const body = await refresh();
  assertOnlyTrustedGhRan();
  assert.equal(body.count, 1);
});

test("refresh skips a gh outside the session directory that links into it", { skip }, async () => {
  resetRecords();
  const linkDir = path.join(tmp, "link-to-planted");
  fs.mkdirSync(linkDir);
  fs.symlinkSync(path.join(workspace, "gh"), path.join(linkDir, "gh"));
  setPath(linkDir, trustedBin);
  const body = await refresh();
  assertOnlyTrustedGhRan();
  assert.equal(body.count, 1);
});

test("refresh does not treat a sibling directory sharing the session directory's name as inside it", { skip }, async () => {
  resetRecords();
  const sibling = `${workspace}-tools`;
  fs.mkdirSync(sibling);
  fs.copyFileSync(path.join(trustedBin, "gh"), path.join(sibling, "gh"));
  fs.chmodSync(path.join(sibling, "gh"), 0o755);
  setPath(sibling);
  const body = await refresh();
  assertOnlyTrustedGhRan();
  assert.equal(body.count, 1);
});

test("refresh runs nothing and reports an error when the only gh is in the session directory", { skip }, async () => {
  resetRecords();
  process.env.PATH = ["", ".", workspace].join(path.delimiter);
  const body = await refresh();
  assert.equal(fs.existsSync(plantedMarker), false, "the gh planted in the session directory ran");
  assert.equal(fs.existsSync(plantedGitMarker), false, "the git planted in the session directory ran");
  assert.equal(execFileCalls.length, 0);
  assert.equal(body.count, 0);
});
