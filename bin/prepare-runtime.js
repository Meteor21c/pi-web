#!/usr/bin/env node
"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- npm lifecycle runs as CommonJS. */

// The SDK publishes its own shrinkwrap, which npm can prefer over our root
// overrides. Use the same locked, audited dependency shipped at the app root.
// Keep the replaced copy as a local backup; never delete directories here.
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

function prepareRuntime(packageRoot = path.join(__dirname, "..")) {
  const sdkRoot = path.join(packageRoot, "node_modules", "@earendil-works", "pi-coding-agent");
  const app = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));
  const modules = path.join(packageRoot, "node_modules");
  const mcpRelative = path.join("@earendil-works", "pi-mcp");
  const mcpRoots = [path.join(modules, mcpRelative), path.join(sdkRoot, "node_modules", mcpRelative)];
  for (const name of ["undici", "brace-expansion", "cross-spawn", "minimatch"]) {
    const source = path.join(modules, name);
    const expected = app.dependencies[name];
    const installed = JSON.parse(fs.readFileSync(path.join(source, "package.json"), "utf8"));
    if (!/^\d+\.\d+\.\d+$/.test(expected ?? "") || installed.version !== expected) {
      throw new Error(`Cannot prepare SDK ${name}: expected audited root version ${expected}`);
    }
    // npm can hoist pi-mcp or install it inside the SDK. Both pin cross-spawn.
    const consumers = name === "cross-spawn" ? [sdkRoot, ...mcpRoots] : [sdkRoot];
    for (const consumer of consumers) {
      prepareDependency(modules, consumer, name, source, expected);
    }
  }
}

function prepareDependency(modules, consumer, name, source, expected) {
  const target = path.join(consumer, "node_modules", name);
  if (!fs.existsSync(target)) return; // Normal Node resolution reaches the safe root.
  const current = JSON.parse(fs.readFileSync(path.join(target, "package.json"), "utf8"));
  if (current.version === expected) return;
  const staged = path.join(consumer, "node_modules", `.meteoragent-${name}-${randomUUID()}`);
  fs.cpSync(source, staged, { recursive: true });
  const backupRoot = path.join(modules, ".meteoragent-runtime-backups");
  fs.mkdirSync(backupRoot, { recursive: true });
  const backup = path.join(backupRoot, `${name}-${randomUUID()}`);
  fs.renameSync(target, backup);
  try {
    fs.renameSync(staged, target);
  } catch (error) {
    fs.renameSync(backup, target);
    throw error;
  }
  console.log(`[MeteorAgent] Prepared SDK ${name} ${expected}`);
}

module.exports = { prepareRuntime };
if (require.main === module) prepareRuntime();
