import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = path.join(repoRoot, "skills/drawio/scripts/drawio-to-png.mjs");

test("draw.io CLI export passes the diagram path as one argument and does not use a shell", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-cli-"));
  const registerPath = path.join(dir, "register.mjs");
  const hookPath = path.join(dir, "hook.mjs");
  const stubPath = path.join(dir, "puppeteer-stub.mjs");
  const fakeCli = path.join(dir, "drawio");
  const argvFile = path.join(dir, "argv.txt");
  const input = path.join(dir, "$(touch pwned).drawio");
  const output = path.join(dir, "out.png");

  fs.writeFileSync(stubPath, "export default {};\n");
  fs.writeFileSync(hookPath, `export async function resolve(specifier, context, nextResolve) {
  if (specifier === "puppeteer-core") {
    return { url: ${JSON.stringify(new URL(`file://${stubPath}`).href)}, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`);
  fs.writeFileSync(registerPath, `import { register } from "node:module";
register("./hook.mjs", import.meta.url);
`);
  fs.writeFileSync(fakeCli, `#!/bin/sh
printf '%s\\n' "$@" > "$ARGV_FILE"
out=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-o" ]; then
    out=$arg
  fi
  prev=$arg
done
printf 'png' > "$out"
`);
  fs.chmodSync(fakeCli, 0o755);
  fs.writeFileSync(input, "<mxfile></mxfile>\n");

  const result = spawnSync(process.execPath, [
    "--import",
    registerPath,
    scriptPath,
    "--renderer=cli",
    input,
    output,
  ], {
    encoding: "utf8",
    env: { ...process.env, DRAWIO_PATH: fakeCli, ARGV_FILE: argvFile },
  });

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const argv = fs.readFileSync(argvFile, "utf8").split("\n").filter(Boolean);
  assert.equal(argv.at(-1), input);
  assert.equal(fs.existsSync(path.join(dir, "pwned")), false);
  assert.equal(fs.existsSync(path.join(repoRoot, "pwned")), false);
  assert.equal(fs.readFileSync(output, "utf8"), "png");
});
