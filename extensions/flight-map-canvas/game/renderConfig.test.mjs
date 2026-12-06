import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("./renderConfig.js", import.meta.url), "utf8");

function loadConfig(json, injected = true) {
  const context = vm.createContext({ console, json });
  vm.runInContext(`
    var HostBridge = { getInjectedConfig: () => ${injected ? "JSON.parse(json)" : "null"} };
    var XMLHttpRequest = function () {
      this.open = () => {};
      this.send = () => {
        this.responseText = json;
        this.readyState = 4;
        this.status = 200;
        this.onreadystatechange();
      };
    };
  `, context);
  vm.runInContext(source, context);
  context.RenderConfig.load();
  return context;
}

test("both config loaders ignore prototype keys without losing valid settings", () => {
  for (const injected of [true, false]) {
    const context = loadConfig('{"__proto__":{"ab14":true},"constructor":{"prototype":{"ab14":true}},"toString":{"ab14":true},"map":{"__proto__":{"ab14":true},"width":1280}}', injected);
    assert.equal(vm.runInContext("({}).ab14", context), undefined);
    assert.equal(vm.runInContext("({}).toString.ab14", context), undefined);
    assert.equal(context.RenderConfig.get().map.width, 1280);
    assert.equal(Object.hasOwn(context.RenderConfig.get(), "constructor"), false);
  }
});

test("config loading tolerates an own hasOwnProperty setting", () => {
  const context = loadConfig('{"hasOwnProperty":false,"cloud":{"opacity":0.6}}');
  assert.equal(context.RenderConfig.get().cloud.opacity, 0.6);
});

test("config loaders replace scalar intermediates before merging", () => {
  for (const injected of [true, false]) {
    const context = loadConfig('{"map":{"maxTiles":{"toString":{"ab14":true}}},"cloud":{"enabled":{"valueOf":{"ab14":true}}}}', injected);
    assert.equal(vm.runInContext("Number.prototype.toString.ab14", context), undefined);
    assert.equal(vm.runInContext("Boolean.prototype.valueOf.ab14", context), undefined);
    assert.equal(context.RenderConfig.get().map.maxTiles.toString.ab14, true);
  }
});

test("set replaces scalar intermediates before descending", () => {
  const context = loadConfig("{}");
  context.RenderConfig.set("map.maxTiles.toString.ab14", true);
  context.RenderConfig.set("cloud.enabled.valueOf.ab14", true);
  assert.equal(vm.runInContext("Number.prototype.toString.ab14", context), undefined);
  assert.equal(vm.runInContext("Boolean.prototype.valueOf.ab14", context), undefined);
  assert.equal(context.RenderConfig.get().map.maxTiles.toString.ab14, true);
});

test("set rejects prototype path segments before changing any configuration", () => {
  const context = loadConfig("{}");
  const original = JSON.stringify(context.RenderConfig.get());
  for (const path of ["__proto__.ab14", "constructor.prototype.ab14", "map.__proto__.ab14", "new.prototype.ab14"]) {
    assert.throws(() => context.RenderConfig.set(path, true), /Invalid config path/);
    assert.equal(JSON.stringify(context.RenderConfig.get()), original);
    assert.equal(vm.runInContext("({}).ab14", context), undefined);
  }
  context.RenderConfig.set("cloud.opacity", 0.7);
  assert.equal(context.RenderConfig.get().cloud.opacity, 0.7);
  context.RenderConfig.set("valueOf.ab14", true);
  assert.equal(vm.runInContext("({}).valueOf.ab14", context), undefined);
  assert.equal(context.RenderConfig.get().valueOf.ab14, true);
});
