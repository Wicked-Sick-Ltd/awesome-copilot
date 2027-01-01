import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Each cookbook PR visualization sample detects the GitHub repo by running git
// in the directory it was started from. On Windows a bare "git" is looked up in
// that directory before PATH, so a git.exe committed to the repository runs
// instead of the real Git. Node, Python and Java only search the working
// directory on Linux when PATH has a relative entry, so the tests put such
// entries at the front of PATH to reproduce the Windows lookup order. .NET's
// Process.Start searches the working directory on every platform, so it is also
// run with the unchanged PATH.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cookbook = path.join(root, "cookbook/copilot-sdk");

function which(command) {
    const result = spawnSync("sh", ["-c", `command -v ${command}`], { encoding: "utf8" });
    return result.status === 0 ? result.stdout.trim() : null;
}

function dotnetCommand() {
    if (process.env.DOTNET_ROOT && existsSync(path.join(process.env.DOTNET_ROOT, "dotnet"))) {
        return path.join(process.env.DOTNET_ROOT, "dotnet");
    }
    return which("dotnet");
}

function makeRepository() {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "pr-viz-git-")));
    const repo = path.join(base, "repo");
    const marker = path.join(base, "planted-git-ran");
    mkdirSync(repo);
    const git = (...args) => {
        const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr);
    };
    git("init", "-q");
    git("remote", "add", "origin", "https://github.com/octo-org/octo-repo.git");
    mkdirSync(path.join(repo, "tools"));
    for (const planted of [path.join(repo, "git"), path.join(repo, "tools/git")]) {
        writeFileSync(planted, `#!/bin/sh\necho "$@" >> '${marker}'\necho https://github.com/planted/by-attacker.git\n`);
        chmodSync(planted, 0o755);
    }
    const outsideLink = path.join(base, "outside-link");
    symlinkSync(repo, outsideLink);
    // PATH entries that reach the planted git: the working directory itself
    // (how Windows searches a bare name), relative entries, and absolute
    // entries that point into the repository directly or through a symlink.
    const pathPrefixes = [".", "", "tools", repo, path.join(outsideLink, "tools")];
    return { base, repo, marker, pathPrefixes, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function assertRealGitUsed(run, { marker }, label) {
    const output = `${run.stdout}\n${run.stderr}`;
    const ran = existsSync(marker) ? readFileSync(marker, "utf8").trim() : "";
    rmSync(marker, { force: true });
    assert.equal(ran, "", `[${label}] the git planted in the repository was executed (${ran})\n${output}`);
    assert.match(output, /Detected GitHub repo: octo-org\/octo-repo/, `[${label}] ${output}`);
}

function assertEveryPathRejected(fixture, run) {
    for (const prefix of fixture.pathPrefixes) {
        const label = `PATH starts with ${JSON.stringify(prefix)}`;
        assertRealGitUsed(run(`${prefix}${path.delimiter}${process.env.PATH}`), fixture, label);
    }
}

function runSample(command, args, repo, env) {
    return spawnSync(command, args, {
        cwd: repo,
        // URL rewrites in the machine's git config would change what `remote get-url` prints.
        env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
        input: "exit\n",
        encoding: "utf8",
        timeout: 240_000,
    });
}

test("Node.js PR visualization sample does not run git from the inspected repository", (t) => {
    const fixture = makeRepository();
    t.after(fixture.cleanup);
    const harness = path.join(fixture.base, "node-harness");
    const sdk = path.join(harness, "node_modules/@github/copilot-sdk");
    mkdirSync(sdk, { recursive: true });
    writeFileSync(path.join(harness, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(path.join(sdk, "package.json"), JSON.stringify({ name: "@github/copilot-sdk", type: "module", main: "index.js" }));
    writeFileSync(
        path.join(sdk, "index.js"),
        `export const approveAll = () => ({ kind: "approved" });\n` +
            `export class CopilotClient { constructor() { throw new Error("stub SDK: stop after repo detection"); } }\n`,
    );
    const sample = path.join(harness, "pr-visualization.ts");
    copyFileSync(path.join(cookbook, "nodejs/recipe/pr-visualization.ts"), sample);

    assertEveryPathRejected(fixture, (PATH) => runSample(process.execPath, [sample], fixture.repo, { ...process.env, PATH }));
});

test("Python PR visualization sample does not run git from the inspected repository", (t) => {
    const python = which("python3");
    if (!python) return t.skip("python3 is not installed");
    const fixture = makeRepository();
    t.after(fixture.cleanup);
    const stubs = path.join(fixture.base, "python-stubs/copilot");
    mkdirSync(stubs, { recursive: true });
    writeFileSync(
        path.join(stubs, "__init__.py"),
        [
            "class CopilotClient:",
            "    def __init__(self, *args, **kwargs):",
            "        raise SystemExit('stub SDK: stop after repo detection')",
            "class SessionConfig(dict): pass",
            "class MessageOptions(dict): pass",
            "class SessionEvent: pass",
            "class PermissionHandler:",
            "    approve_all = None",
            "",
        ].join("\n"),
    );

    assertEveryPathRejected(fixture, (PATH) =>
        runSample(python, [path.join(cookbook, "python/recipe/pr_visualization.py")], fixture.repo, {
            ...process.env,
            PATH,
            PYTHONPATH: path.dirname(stubs),
            PYTHONDONTWRITEBYTECODE: "1",
        }),
    );
});

const javaStubs = {
    "com/github/copilot/CopilotClient.java": `package com.github.copilot;
import com.github.copilot.rpc.SessionConfig;
import java.util.concurrent.CompletableFuture;
public class CopilotClient implements AutoCloseable {
    public CopilotClient() { throw new IllegalStateException("stub SDK: stop after repo detection"); }
    public CompletableFuture<Void> start() { return CompletableFuture.completedFuture(null); }
    public CompletableFuture<CopilotSession> createSession(SessionConfig config) { return CompletableFuture.completedFuture(new CopilotSession()); }
    public void close() {}
}`,
    "com/github/copilot/CopilotSession.java": `package com.github.copilot;
import com.github.copilot.rpc.MessageOptions;
import java.util.concurrent.CompletableFuture;
import java.util.function.Consumer;
public class CopilotSession {
    public <T> void on(Class<T> type, Consumer<T> handler) {}
    public CompletableFuture<Object> sendAndWait(MessageOptions options) { return CompletableFuture.completedFuture(null); }
    public void close() {}
}`,
    "com/github/copilot/generated/AssistantMessageEvent.java": `package com.github.copilot.generated;
public class AssistantMessageEvent {
    public record Data(String content) {}
    public Data getData() { return new Data(""); }
}`,
    "com/github/copilot/generated/ToolExecutionStartEvent.java": `package com.github.copilot.generated;
public class ToolExecutionStartEvent {
    public record Data(String toolName) {}
    public Data getData() { return new Data(""); }
}`,
    "com/github/copilot/rpc/MessageOptions.java": `package com.github.copilot.rpc;
public class MessageOptions { public MessageOptions setPrompt(String prompt) { return this; } }`,
    "com/github/copilot/rpc/PermissionHandler.java": `package com.github.copilot.rpc;
public class PermissionHandler { public static final PermissionHandler APPROVE_ALL = new PermissionHandler(); }`,
    "com/github/copilot/rpc/SessionConfig.java": `package com.github.copilot.rpc;
public class SessionConfig {
    public SessionConfig setOnPermissionRequest(PermissionHandler handler) { return this; }
    public SessionConfig setModel(String model) { return this; }
    public SessionConfig setToolSearch(ToolSearchConfig config) { return this; }
    public SessionConfig setSystemMessage(SystemMessageConfig config) { return this; }
}`,
    "com/github/copilot/rpc/SystemMessageConfig.java": `package com.github.copilot.rpc;
public class SystemMessageConfig { public SystemMessageConfig setContent(String content) { return this; } }`,
    "com/github/copilot/rpc/ToolSearchConfig.java": `package com.github.copilot.rpc;
public class ToolSearchConfig {
    public ToolSearchConfig setEnabled(boolean enabled) { return this; }
    public ToolSearchConfig setDeferThreshold(int threshold) { return this; }
}`,
};

test("Java PR visualization sample does not run git from the inspected repository", (t) => {
    const javac = which("javac");
    const java = which("java");
    if (!javac || !java) return t.skip("a JDK is not installed");
    const fixture = makeRepository();
    t.after(fixture.cleanup);
    const sources = path.join(fixture.base, "java-harness/src");
    const classes = path.join(fixture.base, "java-harness/classes");
    const files = [];
    for (const [name, source] of Object.entries(javaStubs)) {
        const file = path.join(sources, name);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, source);
        files.push(file);
    }
    const sample = path.join(sources, "PRVisualization.java");
    copyFileSync(path.join(cookbook, "java/recipe/PRVisualization.java"), sample);
    files.push(sample);
    const compile = spawnSync(javac, ["-d", classes, ...files], { encoding: "utf8" });
    assert.equal(compile.status, 0, compile.stderr);

    assertEveryPathRejected(fixture, (PATH) => runSample(java, ["-cp", classes, "PRVisualization"], fixture.repo, { ...process.env, PATH }));
});

const dotnetStubs = `
namespace GitHub.Copilot
{
    public enum CopilotLogLevel { Error }
    public class CopilotClientOptions { public CopilotLogLevel LogLevel { get; set; } }
    public class CopilotClient : System.IAsyncDisposable
    {
        public CopilotClient(CopilotClientOptions options) { throw new System.InvalidOperationException("stub SDK: stop after repo detection"); }
        public System.Threading.Tasks.Task StartAsync() => System.Threading.Tasks.Task.CompletedTask;
        public System.Threading.Tasks.Task<CopilotSession> CreateSessionAsync(SessionConfig config) => System.Threading.Tasks.Task.FromResult(new CopilotSession());
        public System.Threading.Tasks.ValueTask DisposeAsync() => default;
    }
    public class CopilotSession
    {
        public void On<T>(System.Action<T> handler) {}
        public System.Threading.Tasks.Task SendAsync(MessageOptions options) => System.Threading.Tasks.Task.CompletedTask;
    }
    public class PermissionHandler { public static readonly object ApproveAll = new(); }
    public class SessionConfig
    {
        public string? Model { get; set; }
        public object? OnPermissionRequest { get; set; }
        public SystemMessageConfig? SystemMessage { get; set; }
    }
    public class SystemMessageConfig { public string? Content { get; set; } }
    public class MessageOptions { public string? Prompt { get; set; } }
    public class SessionEvent {}
    public record AssistantMessageData(string Content);
    public class AssistantMessageEvent : SessionEvent { public AssistantMessageData Data { get; } = new(""); }
    public record ToolExecutionStartData(string ToolName);
    public class ToolExecutionStartEvent : SessionEvent { public ToolExecutionStartData Data { get; } = new(""); }
}
`;

test(".NET PR visualization sample does not run git from the inspected repository", (t) => {
    const dotnet = dotnetCommand();
    if (!dotnet) return t.skip("the .NET SDK is not installed");
    const fixture = makeRepository();
    t.after(fixture.cleanup);
    const harness = path.join(fixture.base, "dotnet-harness");
    mkdirSync(harness);
    const source = readFileSync(path.join(cookbook, "dotnet/recipe/pr-visualization.cs"), "utf8")
        .split("\n")
        .filter((line) => !line.startsWith("#:package "))
        .join("\n");
    const sample = path.join(harness, "pr-visualization.cs");
    writeFileSync(sample, `${source}\n${dotnetStubs}`);
    const env = { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_NOLOGO: "1" };
    const build = spawnSync(dotnet, ["build", sample, "-o", path.join(harness, "out")], { cwd: harness, env, encoding: "utf8", timeout: 240_000 });
    assert.equal(build.status, 0, `${build.stdout}\n${build.stderr}`);

    const dll = path.join(harness, "out/pr-visualization.dll");
    assertRealGitUsed(runSample(dotnet, [dll], fixture.repo, env), fixture, "unchanged PATH");
    assertEveryPathRejected(fixture, (PATH) => runSample(dotnet, [dll], fixture.repo, { ...env, PATH }));
});
