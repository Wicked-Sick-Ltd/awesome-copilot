import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptsDir = path.join(repoRoot, "skills/draw-io-diagram-generator/scripts");

function runPython(script, args) {
  return spawnSync("python3", [path.join(scriptsDir, script), ...args], {
    encoding: "utf8",
  });
}

const validDiagram = `<?xml version="1.0" encoding="UTF-8"?>
<mxfile>
  <diagram name="Page-1">
    <mxGraphModel>
      <root>
        <mxCell id="0"/>
        <mxCell id="1" parent="0"/>
        <mxCell id="2" value="Title" style="text;fontSize=18;" vertex="1" parent="1">
          <mxGeometry x="10" y="10" width="200" height="40" as="geometry"/>
        </mxCell>
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>
`;

const xxeDiagram = `<?xml version="1.0"?>
<!DOCTYPE mxfile [
  <!ENTITY xxe SYSTEM "file:///etc/passwd">
]>
<mxfile>&xxe;</mxfile>
`;

test("draw.io skill installs defusedxml before invoking the scripts", () => {
  const skill = fs.readFileSync(path.join(repoRoot, "skills/draw-io-diagram-generator/SKILL.md"), "utf8");
  const installAt = skill.indexOf("pip install -r .github/skills/draw-io-diagram-generator/scripts/requirements.txt");
  const validateAt = skill.indexOf("validate-drawio.py");
  const addShapeAt = skill.indexOf("add-shape.py");
  assert.ok(installAt !== -1);
  assert.ok(installAt < validateAt);
  assert.ok(installAt < addShapeAt);
});

test("validate-drawio accepts a local diagram and rejects an external entity", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-xml-"));
  const valid = path.join(dir, "ok.drawio");
  const hostile = path.join(dir, "xxe.drawio");
  fs.writeFileSync(valid, validDiagram);
  fs.writeFileSync(hostile, xxeDiagram);

  const ok = runPython("validate-drawio.py", [valid]);
  assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
  assert.match(ok.stdout, /PASS/);

  const blocked = runPython("validate-drawio.py", [hostile]);
  assert.equal(blocked.status, 1, `${blocked.stdout}\n${blocked.stderr}`);
  assert.doesNotMatch(blocked.stdout, /ERROR:/);
  assert.equal(`${blocked.stdout}\n${blocked.stderr}`.includes("root:"), false);
  assert.equal(blocked.stderr.includes("Traceback"), false);
});

test("add-shape reads a local diagram through defusedxml and rejects an external entity", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-shape-"));
  const valid = path.join(dir, "ok.drawio");
  const hostile = path.join(dir, "xxe.drawio");
  fs.writeFileSync(valid, validDiagram);
  fs.writeFileSync(hostile, xxeDiagram);

  const dryRun = runPython("add-shape.py", [valid, "New Step", "10", "20", "--dry-run"]);
  assert.equal(dryRun.status, 0, `${dryRun.stdout}\n${dryRun.stderr}`);
  assert.match(dryRun.stdout, /DRY RUN/);
  assert.equal(fs.readFileSync(valid, "utf8"), validDiagram);

  const blocked = runPython("add-shape.py", [hostile, "New Step", "10", "20", "--dry-run"]);
  assert.equal(blocked.status, 1, `${blocked.stdout}\n${blocked.stderr}`);
  assert.match(blocked.stdout, /XML parse error/);
  assert.equal(blocked.stdout.includes("root:"), false);
});
