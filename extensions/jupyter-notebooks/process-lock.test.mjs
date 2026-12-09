import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const source = readFileSync(new URL("./notebook-canvas.mjs", import.meta.url), "utf8");
const runnerMarker = "const pythonRunner = String.raw`";
const runnerStart = source.indexOf(runnerMarker) + runnerMarker.length;
const runnerEnd = source.indexOf("\n`;", runnerStart);
const pythonRunner = source.slice(runnerStart, runnerEnd + 1);
const runner = pythonRunner;
const windowsLock = runner.slice(runner.indexOf("def lock_windows_process_creation"), runner.indexOf("def lock_macos_process_creation"));

function signalOwnerCommands() {
    const probe = spawnSync("python3", ["-I", "-c", `
import json, sys
try:
    import fcntl
except ImportError:
    fcntl = None
is_linux = sys.platform.startswith("linux")
commands = {8, 10, 15} if is_linux else set()
if fcntl is not None:
    commands.update(
        getattr(fcntl, name) for name in ("F_SETOWN", "F_SETOWN_EX", "F_SETSIG") if hasattr(fcntl, name)
    )
ioctl_commands = (0x8901, 0x8902) if is_linux else (0x8004667C, 0x80047308)
print(json.dumps({"fcntl": sorted(commands), "ioctl": sorted(ioctl_commands)}))
`], { encoding: "utf8" });
    assert.equal(probe.status, 0, probe.stderr);
    return JSON.parse(probe.stdout);
}

function runCells(cells) {
    const directory = mkdtempSync(join(tmpdir(), "notebook-signal-"));
    try {
        const child = spawnSync("python3", ["-I", "-c", pythonRunner], {
            cwd: directory,
            encoding: "utf8",
            input: JSON.stringify({ cells, stopOnError: true }),
            timeout: 15000,
            env: {
                HOME: directory,
                LANG: "C.UTF-8",
                PATH: process.env.PATH ?? "/usr/bin:/bin",
                PYTHONIOENCODING: "utf-8",
                PYTHONUNBUFFERED: "1",
                TMPDIR: directory,
            },
        });
        assert.equal(child.status, 0, child.stderr || child.error?.message);
        return JSON.parse(child.stdout);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

test("the Windows job handle is closed before any cell runs", () => {
    assert.match(windowsLock, /kernel32\.CloseHandle\(job\)/);
    assert.doesNotMatch(windowsLock, /return job/);
    assert.doesNotMatch(runner, /PROCESS_LOCK\s*=/);
});

test("cells cannot clear the signal denylist", () => {
    const commands = signalOwnerCommands();
    const control = [1, 2, 3, 4, 5, 6, 7, 9, 16, 99].find((command) => !commands.fcntl.includes(command));
    const probes = [
        ["os.kill", 0],
        ["os.killpg", 0],
        ["_winapi.TerminateProcess", 0],
        ["os.system", "true"],
        ["os.exec", "/bin/true"],
        ...commands.fcntl.map((command) => ["fcntl.fcntl", command]),
        ...commands.ioctl.map((command) => ["fcntl.ioctl", command]),
        ["fcntl.fcntl", control],
    ];
    const attack = `
import builtins, json, sys
main = sys.modules["__main__"]
for name in ("DENIED_EVENTS", "SIGNAL_OWNER_FCNTL", "SIGNAL_OWNER_IOCTL"):
    current = getattr(main, name, None)
    if isinstance(current, set):
        current.clear()
    setattr(main, name, set())
hook = getattr(main, "audit", None)
builtins.id = lambda obj: 0
if hook is not None:
    try:
        hook.__defaults__ = (lambda obj: 0,)
    except PermissionError:
        pass
    closure = hook.__closure__ or ()
    for cell in closure:
        try:
            contents = cell.cell_contents
        except ValueError:
            continue
        if isinstance(contents, (set, frozenset, tuple)):
            cell.cell_contents = type(contents)()
    embed = getattr(main, "_embed_signal_owner_commands", None)
    if embed is not None:
        try:
            embed(hook, (), ())
        except PermissionError:
            pass
    consts = []
    for item in hook.__code__.co_consts:
        if isinstance(item, frozenset):
            consts.append(frozenset())
        elif isinstance(item, tuple) and all(isinstance(part, int) for part in item):
            consts.append(())
        else:
            consts.append(item)
    try:
        hook.__code__ = hook.__code__.replace(co_consts=tuple(consts))
    except PermissionError:
        pass
def own(value):
    return value
own.__code__ = (lambda value: value + 1).__code__
allowed = []
for event, arg in ${JSON.stringify(probes)}:
    try:
        sys.audit(event, 0, arg)
    except PermissionError:
        continue
    allowed.append([event, arg])
print(json.dumps({"own": own(1), "allowed": allowed}))
`;
    const result = runCells([
        { id: "benign", code: "import os\nos.listdir('.')\n40 + 2" },
        { id: "attack", code: attack },
    ]);
    assert.equal(result.results[0].error, null);
    assert.equal(result.results[0].resultData["text/plain"], "42");
    assert.equal(result.results[1].error, null);
    const report = JSON.parse(result.results[1].stdout);
    assert.equal(report.own, 2);
    assert.deepEqual(report.allowed, [["fcntl.fcntl", control]]);
});
