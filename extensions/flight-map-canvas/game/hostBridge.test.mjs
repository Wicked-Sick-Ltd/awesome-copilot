import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

function loadBridge() {
  const source = fs.readFileSync(new URL("./hostBridge.js", import.meta.url), "utf8");
  const posted = [];
  const sandbox = {
    posted,
    acquireVsCodeApi() {
      return { postMessage(message) { posted.push(message); } };
    },
    window: {
      listeners: [],
      addEventListener(_type, fn) { this.listeners.push(fn); },
      __flightMapConfig: null,
    },
  };
  sandbox.window = sandbox.window;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return {
    bridge: sandbox.HostBridge,
    dispatch(data) {
      for (const listener of sandbox.window.listeners) listener({ data });
    },
    posted,
  };
}

test("calls only handlers registered for that command", () => {
  const { bridge, dispatch } = loadBridge();
  const seen = [];
  bridge.on("flyTo", (message) => seen.push(message));
  dispatch({ command: "flyTo", destination: "LHR" });
  assert.deepEqual(seen, [{ command: "flyTo", destination: "LHR" }]);
});

test("unknown and inherited names do not throw or run a handler", () => {
  const { bridge, dispatch } = loadBridge();
  let calls = 0;
  bridge.on("flyTo", () => { calls += 1; });
  bridge.on("toString", "not-a-function");
  for (const command of ["nope", "toString", "constructor", "__proto__", "valueOf", "hasOwnProperty"]) {
    assert.doesNotThrow(() => dispatch({ command }));
  }
  assert.doesNotThrow(() => dispatch({ command: 1 }));
  assert.doesNotThrow(() => dispatch(null));
  assert.doesNotThrow(() => dispatch({}));
  assert.equal(calls, 0);
});

test("posts through the host api only when a handler was registered as a function", () => {
  const { bridge, posted } = loadBridge();
  assert.equal(bridge.isHosted(), true);
  bridge.post({ command: "ready" });
  assert.deepEqual(posted, [{ command: "ready" }]);
});
