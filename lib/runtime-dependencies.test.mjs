import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { prepareRuntime } = require("../bin/prepare-runtime.js");

test("SDK shrinkwrapped dependencies resolve to the audited root versions after installation", () => {
  const root = mkdtempSync(join(tmpdir(), "magent-runtime-test-"));
  const { dependencies: audited } = require("../package.json");
  const names = ["undici", "brace-expansion", "cross-spawn", "minimatch"];
  const dependencies = Object.fromEntries(names.map(name => [name, audited[name]]));
  writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies }));
  const sdk = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
  mkdirSync(sdk, { recursive: true });
  writeFileSync(join(sdk, "index.js"), "");
  for (const [name, version] of Object.entries(dependencies)) {
    for (const [folder, value] of [[join(root, "node_modules", name), version], [join(sdk, "node_modules", name), "0.0.1"]]) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "package.json"), JSON.stringify({ name, version: value }));
    }
  }
  const mcpLocations = [root, sdk].map(dir => join(dir, "node_modules", "@earendil-works", "pi-mcp"));
  for (const mcp of mcpLocations) {
    const dependency = join(mcp, "node_modules", "cross-spawn");
    mkdirSync(dependency, { recursive: true });
    writeFileSync(join(dependency, "package.json"), JSON.stringify({ version: "7.0.6" }));
  }
  prepareRuntime(root);
  for (const mcp of mcpLocations) {
    const mcpRequire = createRequire(join(mcp, "index.js"));
    assert.equal(mcpRequire("cross-spawn/package.json").version, audited["cross-spawn"]);
  }
  const sdkRequire = createRequire(join(sdk, "index.js"));
  for (const [name, version] of Object.entries(dependencies)) {
    assert.equal(sdkRequire(`${name}/package.json`).version, version);
  }
  const backup = join(root, "node_modules", ".meteoragent-runtime-backups");
  assert.equal(readdirSync(backup).length, names.length + mcpLocations.length);
  prepareRuntime(root);
  assert.equal(readdirSync(backup).length, names.length + mcpLocations.length);
  writeFileSync(join(root, "node_modules", "undici", "package.json"), '{"version":"0.0.0"}');
  assert.throws(() => prepareRuntime(root), /expected audited root version/);
  assert.equal(JSON.parse(readFileSync(join(sdk, "node_modules", "undici", "package.json"))).version, dependencies.undici);
});
