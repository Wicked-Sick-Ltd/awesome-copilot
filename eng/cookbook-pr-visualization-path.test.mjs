import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

// Mirrors cookbook/copilot-sdk/nodejs/recipe/pr-visualization.ts containment helpers.
function pathKey(file) {
    const resolved = path.resolve(file);
    return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
}

function isInsideDirectory(child, parent) {
    const childKey = pathKey(child);
    const parentKey = pathKey(parent);
    const prefix = parentKey.endsWith(path.sep) ? parentKey : `${parentKey}${path.sep}`;
    return childKey === parentKey || childKey.startsWith(prefix);
}

test("path containment matches case aliases on case-insensitive platforms", (t) => {
    if (process.platform !== "win32" && process.platform !== "darwin") {
        return t.skip("case-alias containment is only required on case-insensitive volumes");
    }
    const parent = "/tmp/ExampleRepo";
    const child = path.join(parent, "tools", "git");
    const aliasParent = parent.replace("Example", "example");
    assert.ok(isInsideDirectory(child, aliasParent));
});

test("path containment treats dot-prefixed segments as inside", () => {
    const parent = "/tmp/session";
    const child = path.join(parent, "..bin", "gh");
    assert.ok(isInsideDirectory(child, parent));
});