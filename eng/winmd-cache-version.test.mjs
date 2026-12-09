import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skillDir = path.join(repoRoot, "skills", "winmd-api-search");
const scriptRelPath = path.join(".github", "skills", "winmd-api-search", "scripts", "Update-WinMdCache.ps1");

function findExecutable(name) {
  const finder = process.platform === "win32" ? "where" : "which";
  const result = spawnSync(finder, [name], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.split(/\r?\n/)[0].trim() : null;
}

const pwsh = process.env.PWSH || findExecutable("pwsh");
const dotnet = findExecutable("dotnet");

function escapeXml(value) {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

// Workspace layout the skill expects: <root>/.github/skills/winmd-api-search/scripts.
function createWorkspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "winmd-cache-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(skillDir, path.join(root, ".github", "skills", "winmd-api-search"), { recursive: true });

  // Keep restore offline: the only package source is an empty local folder.
  const feed = path.join(root, "empty-feed");
  fs.mkdirSync(feed);
  fs.writeFileSync(
    path.join(root, "NuGet.Config"),
    `<configuration><packageSources><clear /><add key="local" value="${escapeXml(feed)}" /></packageSources></configuration>\n`
  );
  return root;
}

function writeVersionSource(root, source, version) {
  const value = escapeXml(version);
  if (source === "Directory.Packages.props") {
    fs.writeFileSync(
      path.join(root, source),
      `<Project><ItemGroup><PackageVersion Include="Microsoft.WindowsAppSDK" Version="${value}" /></ItemGroup></Project>\n`
    );
  } else {
    fs.writeFileSync(
      path.join(root, source),
      `<packages><package id="Microsoft.WindowsAppSDK" version="${value}" /></packages>\n`
    );
  }
}

function runScript(root, env = process.env) {
  return spawnSync(pwsh, ["-NoProfile", "-NonInteractive", "-File", path.join(root, scriptRelPath)], {
    cwd: root,
    env: { ...env, DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_NOLOGO: "1" },
    encoding: "utf8",
    timeout: 300_000,
  });
}

for (const source of ["Directory.Packages.props", "packages.config"]) {
  for (const separator of [";", ","]) {
    test(`WinAppSDK version from ${source} cannot inject MSBuild properties with '${separator}'`, {
      skip: !pwsh || !dotnet ? "requires pwsh and dotnet on PATH" : false,
    }, (t) => {
      const root = createWorkspace(t);
      const marker = path.join(root, "injected-target-ran.txt");
      const targets = path.join(root, "injected.targets");
      fs.writeFileSync(
        targets,
        `<Project><Target Name="Injected" BeforeTargets="Restore;Build">` +
          `<WriteLinesToFile File="${escapeXml(marker)}" Lines="ran" Overwrite="true" /></Target></Project>\n`
      );
      writeVersionSource(root, source, `1.6.250205002${separator}CustomAfterMicrosoftCommonTargets=${targets}`);

      const result = runScript(root);

      assert.equal(result.error, undefined, String(result.error));
      assert.equal(
        fs.existsSync(marker),
        false,
        `targets file named in the version string was imported by MSBuild\n${result.stdout}\n${result.stderr}`
      );
    });
  }
}

test("a plain WinAppSDK version is still forwarded to restore and build", {
  skip: !pwsh || process.platform === "win32" ? "requires pwsh and a POSIX shell for the dotnet stub" : false,
}, (t) => {
  const root = createWorkspace(t);
  writeVersionSource(root, "Directory.Packages.props", "1.7.250310001-preview1");

  const binDir = path.join(root, "stub-bin");
  const argLog = path.join(root, "dotnet-args.log");
  fs.mkdirSync(binDir);
  fs.writeFileSync(
    path.join(binDir, "dotnet"),
    [
      "#!/bin/sh",
      `if [ "$1" = "--list-sdks" ]; then echo "8.0.100 [/stub]"; exit 0; fi`,
      `printf '%s\\n' "$@" >> "${argLog}"`,
      `echo "---" >> "${argLog}"`,
      `[ "$1" = "restore" ] && exit 0`,
      "exit 1",
      "",
    ].join("\n"),
    { mode: 0o755 }
  );

  runScript(root, { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}` });

  const invocations = fs.readFileSync(argLog, "utf8").split("---\n").filter(Boolean).map((block) => block.trimEnd().split("\n"));
  assert.deepEqual(invocations.map((args) => args[0]), ["restore", "build"]);
  for (const args of invocations) {
    assert.ok(args.includes("-p:WinAppSdkVersion=1.7.250310001-preview1"), args.join(" "));
  }
});
