import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { registerHooks } from "node:module";
import { promises as fs } from "node:fs";
import test from "node:test";
import { createInstanceServer } from "./modernization-workflow/lib/server.mjs";
import { configureWorkflow, setStepStatus } from "./modernization-workflow/lib/state.mjs";
import { startCanvasServer } from "./windows-app-storage-inspector-cleanup/src/api/server.mjs";

test("workflow responses do not expose parser exception details", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "ab14-workflow-"));
  await mkdir(join(workspace, ".github", "modernize"), { recursive: true });
  await writeFile(join(workspace, ".github", "modernize", "canvas-default.json"), "internal-parser-marker");
  const rec = await createInstanceServer({ workspace, stateId: "default", initialConfig: {} });
  try {
    const response = await fetch(rec.url);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "Workflow request could not be completed." });
  } finally {
    await new Promise((resolve) => rec.server.close(resolve));
    await rm(workspace, { recursive: true, force: true });
  }
});

test("storage responses keep error codes without exposing exception messages", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  let server;
  let code = "EACCES";
  try {
    server = await startCanvasServer({
      subscribe: () => () => {},
      getState: () => { throw Object.assign(new Error("internal-storage-marker"), { code }); },
    });
    const url = new URL(server.url);
    url.pathname = "/api/state";
    const response = await fetch(url);
    assert.deepEqual(await response.json(), { code: "EACCES", message: "Storage request could not be completed." });
    for (const [expectedCode, guidance] of [
      ["categorizer_duplicate", /already has a custom categorizer/],
      ["analyzer_command_cancelled", /was cancelled/],
      ["analyzer_command_running", /Wait for the active analyzer command/],
      ["analyzer_command_confirmation_required", /Explicit confirmation is required/],
      ["cleanup_preview_unknown", /create a new preview/],
      ["cleanup_safety_disabled", /Enable it in the Cleanup safety panel/],
      ["cleanup_path_unavailable", /Check permissions and create a new preview/],
      ["__proto__", /Storage request could not be completed/],
    ]) {
      code = expectedCode;
      const body = await (await fetch(url)).json();
      assert.equal(body.code, code);
      assert.match(body.message, guidance);
      assert.doesNotMatch(body.message, /internal-storage-marker/);
    }
  } finally {
    if (server) await server.close();
    Object.defineProperty(process, "platform", platform);
  }
});

test("workflow validation responses retain actionable messages", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "ab14-validation-"));
  const rec = await createInstanceServer({
    workspace, stateId: "default", initialConfig: {},
    onConfigure: input => configureWorkflow(workspace, "default", input),
    onSetStep: (step, status) => setStepStatus(workspace, "default", step, status),
  });
  try {
    const html = await (await fetch(rec.url)).text();
    const token = JSON.parse(html.match(/const TOKEN=("[^"]+");/)[1]);
    for (const [path, body, message] of [
      ["configure", { language: "invalid" }, "Language must be auto, dotnet, java, or cpp."],
      ["configure", { delegate: "invalid" }, "Execution must be local or cloud."],
      ["configure", { goal: "" }, "Source and modernization goal are required."],
      ["configure", { planName: "invalid/name" }, "Plan name must contain only letters, numbers, dots, underscores, and hyphens."],
      ["step", { step: "invalid", status: "pending" }, "Unknown workflow step."],
      ["step", { step: "assess", status: "invalid" }, "Unknown step status."],
    ]) {
      const response = await fetch(new URL(`/api/${path}`, rec.url), {
        method: "POST", headers: { "x-canvas-token": token }, body: JSON.stringify(body),
      });
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: message });
    }
    const invalid = await fetch(new URL("/api/configure", rec.url), {
      method: "POST", headers: { "x-canvas-token": token }, body: "internal-parser-marker",
    });
    assert.deepEqual(await invalid.json(), { error: "Request body is not valid JSON." });
  } finally {
    await new Promise(resolve => rec.server.close(resolve));
    await rm(workspace, { recursive: true, force: true });
  }
});

test("GitHub failures retain safe guidance without exposing upstream details", async () => {
  const root = await mkdtemp(join(tmpdir(), "ab14-github-"));
  const previous = process.env.COPILOT_HOME;
  process.env.COPILOT_HOME = root;
  const { GitHubApiError } = await import("./pr-artifact-explorer/github.mjs");
  const key = Symbol.for("ab14-test-github-error");
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "./accounts.mjs" && context.parentURL?.endsWith("server.mjs?github-error-test")) {
        return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(`
          export function resolveAccounts() { throw globalThis[Symbol.for("ab14-test-github-error")]; }
          export function invalidateAccounts() {}
        `) };
      }
      return next(specifier, context);
    },
  });
  let api;
  try { api = await import("./pr-artifact-explorer/server.mjs?github-error-test"); }
  finally { hooks.deregister(); }
  const entry = await api.startInstance("github-error-test", null);
  try {
    for (const [status, expected] of [[401, /Select a usable GitHub account/], [502, /Try again later/]]) {
      globalThis[key] = new GitHubApiError("internal-upstream-marker", status);
      const response = await fetch(new URL("/api/accounts", entry.url), {
        headers: { "x-pr-artifact-explorer-token": entry.token },
      });
      assert.equal(response.status, status);
      const body = await response.json();
      assert.match(body.error, expected);
      assert.doesNotMatch(body.error, /internal-upstream-marker/);
    }
  } finally {
    delete globalThis[key];
    await api.stopInstance("github-error-test");
    if (previous === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("artifact responses mask filesystem exceptions and preserve explicit client errors", async () => {
  const root = await mkdtemp(join(tmpdir(), "ab14-artifact-"));
  const previous = process.env.COPILOT_HOME;
  process.env.COPILOT_HOME = root;
  const { startInstance, stopInstance } = await import("./pr-artifact-explorer/server.mjs");
  const entry = await startInstance("error-response-test", null);
  try {
    const url = new URL("/assets/octicons/missing-artifact.svg", entry.url);
    const response = await fetch(url);
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "Artifact request could not be completed.", status: 500 });
    const missing = await fetch(new URL("/not-a-route", entry.url));
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error, "Route not found.");
    for (const [repository, status, message] of [
      [{ toString: null }, 500, "Artifact request could not be completed."],
      ["invalid", 400, "Repository must use the owner/name format."],
      ["../example", 400, "Repository owner and name cannot be dot segments."],
    ]) {
      const favorite = await fetch(new URL("/api/repositories/favorite", entry.url), {
        method: "POST",
        headers: { "content-type": "application/json", "x-pr-artifact-explorer-token": entry.token },
        body: JSON.stringify({ repository, favorite: true }),
      });
      assert.equal(favorite.status, status);
      assert.deepEqual(await favorite.json(), { error: message, status });
    }
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        if (specifier === "./cache.mjs" && context.parentURL?.endsWith("preview.mjs?error-response-test")) {
          return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(`
            let calls = 0;
            export async function getCachedEntry() {
              if (calls++) throw new Error("internal-preview-marker");
              return { entry: { name: "index.html", supported: true } };
            }
          `) };
        }
        return next(specifier, context);
      },
    });
    const preview = await import("./pr-artifact-explorer/preview.mjs?error-response-test");
    hooks.deregister();
    try {
      const previewUrl = await preview.startStaticPreview("1", "index.html", { theme: "dark", parentOrigin: entry.origin });
      const result = await fetch(previewUrl);
      assert.equal(result.status, 404);
      assert.equal(await result.text(), "Preview file could not be loaded.");
    } finally {
      await preview.stopAllStaticPreviews();
    }
  } finally {
    await stopInstance("error-response-test");
    if (previous === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("artifact cache errors keep recovery guidance and hide internal details in events and summaries", async () => {
  const root = await mkdtemp(join(tmpdir(), "ab14-cache-"));
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "./constants.mjs" && context.parentURL?.endsWith("cache.mjs?cache-errors")) {
        return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(`
          export const CACHE_ROOT = ${JSON.stringify(root)};
          export const ARTIFACT_DOWNLOAD_IDLE_TIMEOUT_MS = 60_000;
          export const MAX_ARCHIVE_BYTES = 1024, MAX_INLINE_PREVIEW_BYTES = 1024, MIN_CACHE_FREE_BYTES = 0;
        `) };
      }
      return next(specifier, context);
    },
  });
  let cache;
  try { cache = await import("./pr-artifact-explorer/cache.mjs?cache-errors"); }
  finally { hooks.deregister(); }
  try {
    await writeFile(join(root, "1.json"), "internal-parser-marker");
    const events = [];
    await assert.rejects(cache.inspectArtifact(null, "example/example", "1", {
      onProgress: event => events.push(event),
    }));
    const summary = await cache.getCacheSummary();
    for (const value of [events, summary.errors]) {
      const output = JSON.stringify(value);
      assert.match(output, /Remove this artifact from the cache/);
      assert.doesNotMatch(output, /internal-parser-marker|ab14-cache-/);
    }
    const unexpected = new Error("internal-filesystem-marker");
    assert.equal(cache.artifactErrorMessage(unexpected), "Artifact request could not be completed.");
    await assert.rejects(cache.getCachedEntry("2", "index.html"), error => {
      assert.equal(cache.artifactErrorMessage(error), "Artifact is not cached. Inspect it first.");
      return true;
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("storage state and cleanup results hide internal failures", async () => {
  const root = await mkdtemp(join(tmpdir(), "ab14-storage-"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const profile = process.env.USERPROFILE;
  process.env.USERPROFILE = root;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    const { StorageService } = await import("./windows-app-storage-inspector-cleanup/src/core/storage-service.mjs");
    const { executeCleanupPreview } = await import("./windows-app-storage-inspector-cleanup/src/core/cleanup.mjs");
    const fail = async () => { throw new Error("internal-storage-marker"); };
    const service = new StorageService({
      categorizerStore: { all: async () => [], list: async () => ({ builtIn: [], custom: [] }) },
      discoverAnalyzerManagedPaths: async () => [],
      scanStorage: fail,
      createCleanupPreview: fail,
    });
    const events = [];
    service.subscribe(state => events.push(state));
    await service.startScan({ scopes: ["profile"] });
    await service.waitForScan();
    assert.equal(service.getState().scan.error.message, "Storage request could not be completed.");
    service.result = { candidates: [], roots: [{ path: root }], analyzerManagedPaths: [] };
    await service.setCleanupSafety({ directCleanupEnabled: true, acknowledged: true });
    await assert.rejects(service.previewCleanup({ source: "scan", itemIds: ["1"] }));
    assert.equal(service.getState().cleanup.error.message, "Storage request could not be completed.");
    assert.doesNotMatch(JSON.stringify(events), /internal-storage-marker/);
    const outcome = await executeCleanupPreview({
      preview: {
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        approvedRoots: [{ path: root }], analyzerProtectedPaths: [],
        entries: [1, 2, 3].map(id => ({ id, path: join(root, String(id)), bytes: 1 })),
      },
      confirmed: true, knownFolderPaths: [],
      revalidateEntry: async entry => { if (entry.id === 1) return fail(); return entry; },
      recycleBin: async paths => ({
        results: [{ path: paths[0], success: false, error: "internal-process-marker" }],
        interruption: { code: "cleanup_timeout", message: "internal-timeout-marker" },
      }),
    });
    assert.equal(outcome.failed.length, 2);
    assert.equal(outcome.unknown.length, 1);
    assert.match(outcome.failed[1].error, /Check permissions/);
    assert.match(outcome.unknown[0].error, /Check the selected items before retrying/);
    assert.doesNotMatch(JSON.stringify(outcome), /internal-.*-marker/);
  } finally {
    Object.defineProperty(process, "platform", platform);
    if (profile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = profile;
    await rm(root, { recursive: true, force: true });
  }
});

test("APNG responses hide unexpected filesystem errors", async () => {
  const key = Symbol.for("ab14-test-canvas");
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "@github/copilot-sdk/extension") {
        return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(`
          export const createCanvas = value => value;
          export const joinSession = async value => {
            globalThis[Symbol.for("ab14-test-canvas")] = value.canvases[0];
            return { log() {} };
          };
          export class CanvasError extends Error {
            constructor(code, message) { super(message); this.code = code; }
          }
        `) };
      }
      return next(specifier, context);
    },
  });
  try {
    await import("./apng-studio/extension.mjs");
  } finally {
    hooks.deregister();
  }
  const canvas = globalThis[key];
  delete globalThis[key];
  const artifacts = new URL("./apng-studio/artifacts/", import.meta.url);
  await mkdir(artifacts, { recursive: true });
  const projectDir = await mkdtemp(new URL("ab14-", artifacts));
  const projectId = basename(projectDir);
  const context = { instanceId: projectId, input: { projectId } };
  const readFile = fs.readFile;
  try {
    const opened = await canvas.open(context);
    fs.readFile = async () => { throw new Error("internal-apng-marker"); };
    const response = await fetch(opened.url);
    assert.equal(response.status, 500);
    assert.equal(await response.text(), "APNG request could not be completed.");
  } finally {
    fs.readFile = readFile;
    await canvas.onClose(context);
    await rm(projectDir, { recursive: true, force: true });
  }
});
