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
  const dependencies = {
    undici: audited.undici,
    "brace-expansion": audited["brace-expansion"],
    semver: audited.semver,
  };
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
  prepareRuntime(root);
  const sdkRequire = createRequire(join(sdk, "index.js"));
  for (const [name, version] of Object.entries(dependencies)) {
    assert.equal(sdkRequire(`${name}/package.json`).version, version);
  }
  const backup = join(root, "node_modules", ".meteoragent-runtime-backups");
  assert.equal(readdirSync(backup).length, 3);
  prepareRuntime(root);
  assert.equal(readdirSync(backup).length, 3);
  writeFileSync(join(root, "node_modules", "undici", "package.json"), '{"version":"0.0.0"}');
  assert.throws(() => prepareRuntime(root), /expected audited root version/);
  assert.equal(JSON.parse(readFileSync(join(sdk, "node_modules", "undici", "package.json"))).version, dependencies.undici);
});

test("all @earendil-works Pi packages are pinned to the same exact direct version", () => {
  const { dependencies } = require("../package.json");
  const expectedPackages = [
    "@earendil-works/pi-agent-core",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-codemode",
    "@earendil-works/pi-coding-agent",
    "@earendil-works/pi-mcp",
    "@earendil-works/pi-schema",
    "@earendil-works/pi-telemetry",
    "@earendil-works/pi-tui",
  ];
  const versions = new Set(expectedPackages.map((name) => dependencies[name]));
  assert.equal(versions.size, 1);
  const [version] = versions;
  assert.match(version, /^\d+\.\d+\.\d+$/);
});
