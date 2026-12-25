#!/usr/bin/env node
"use strict";

// Next.js skips proxy.ts for on-demand revalidation. A baked-in previewModeId
// in a distributed build would let requests bypass password and Origin checks.
// Replace both preview secret copies with fresh random values before starting
// Next on every launch, and fail closed if either file cannot be updated.

/* eslint-disable @typescript-eslint/no-require-imports -- Runs as plain CommonJS before Next starts. */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const PRERENDER_MANIFEST = "prerender-manifest.json";
const PREVIEW_PROPS = path.join("server", "preview-props.json");

function freshPreviewSecrets() {
  return {
    previewModeId: crypto.randomBytes(16).toString("hex"),
    previewModeSigningKey: crypto.randomBytes(32).toString("hex"),
    previewModeEncryptionKey: crypto.randomBytes(32).toString("hex"),
  };
}

function hasPreviewSecrets(value) {
  return ["previewModeId", "previewModeSigningKey", "previewModeEncryptionKey"]
    .every((key) => typeof value?.[key] === "string" && value[key].length > 0);
}

function replaceJson(file, value) {
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (error) {
    if (error.code !== "EEXIST") {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // Best effort after a failed write.
      }
    }
    throw error;
  }
}

function readPreviewManifests(nextDir) {
  let file;
  let manifest;
  let props;
  try {
    file = PRERENDER_MANIFEST;
    manifest = JSON.parse(fs.readFileSync(path.join(nextDir, file), "utf8"));
    if (!hasPreviewSecrets(manifest?.preview)) return { ok: false, reason: "unexpected-shape", file };
    file = PREVIEW_PROPS;
    props = JSON.parse(fs.readFileSync(path.join(nextDir, file), "utf8"));
    if (!hasPreviewSecrets(props)) return { ok: false, reason: "unexpected-shape", file };
  } catch (error) {
    return { ok: false, reason: error.code === "ENOENT" ? "missing" : "unreadable", file };
  }
  return { ok: true, manifest, props };
}

function rotatePreviewSecrets(nextDir) {
  const loaded = readPreviewManifests(nextDir);
  if (!loaded.ok) return loaded;

  const secrets = freshPreviewSecrets();
  let file;
  try {
    // Replace the server runtime copy first. Any failure stops startup.
    file = PREVIEW_PROPS;
    replaceJson(path.join(nextDir, file), { ...loaded.props, ...secrets });
    file = PRERENDER_MANIFEST;
    loaded.manifest.preview = { ...loaded.manifest.preview, ...secrets };
    replaceJson(path.join(nextDir, file), loaded.manifest);
  } catch {
    return { ok: false, reason: "unwritable", file };
  }
  return { ok: true };
}

function normalizeOverridePath(filePath) {
  if (typeof filePath !== "string" && !(filePath instanceof URL)) return null;
  const asPath = filePath instanceof URL ? filePath.pathname : filePath;
  return path.resolve(asPath);
}

function encodeOverrideContent(text, options) {
  const encoding = typeof options === "string" ? options : options?.encoding;
  return encoding ? Buffer.from(text, "utf8").toString(encoding) : Buffer.from(text, "utf8");
}

/**
 * Rotates Next.js preview secrets purely in memory for read-only signed desktop
 * app bundles (macOS `.app` / Windows install dirs) without mutating `.next` on disk.
 */
function installInMemoryPreviewSecrets(nextDir) {
  const loaded = readPreviewManifests(nextDir);
  if (!loaded.ok) return loaded;

  const secrets = freshPreviewSecrets();
  const manifestPath = path.resolve(nextDir, PRERENDER_MANIFEST);
  const propsPath = path.resolve(nextDir, PREVIEW_PROPS);
  const overrides = new Map([
    [manifestPath, JSON.stringify({ ...loaded.manifest, preview: { ...loaded.manifest.preview, ...secrets } })],
    [propsPath, JSON.stringify({ ...loaded.props, ...secrets })],
  ]);

  // Also map realpaths when available (e.g. macOS /var -> /private/var).
  for (const [key, value] of Array.from(overrides.entries())) {
    try {
      const real = fs.realpathSync(key);
      if (real !== key) overrides.set(real, value);
    } catch {
      // Keep resolved path only.
    }
  }

  const origReadFileSync = fs.readFileSync;
  const origPromisesReadFile = fs.promises.readFile;
  fs.readFileSync = function patchedReadFileSync(filePath, options) {
    const resolved = normalizeOverridePath(filePath);
    if (resolved && overrides.has(resolved)) {
      return encodeOverrideContent(overrides.get(resolved), options);
    }
    return origReadFileSync.apply(this, arguments);
  };
  fs.promises.readFile = async function patchedReadFile(filePath, options) {
    const resolved = normalizeOverridePath(filePath);
    if (resolved && overrides.has(resolved)) {
      return encodeOverrideContent(overrides.get(resolved), options);
    }
    return origPromisesReadFile.apply(this, arguments);
  };

  return {
    ok: true,
    secrets,
    restore() {
      fs.readFileSync = origReadFileSync;
      fs.promises.readFile = origPromisesReadFile;
    },
  };
}

function prepareInMemoryPreviewSecrets(nextDir) {
  const result = installInMemoryPreviewSecrets(nextDir);
  if (result.ok) return true;
  const detail = {
    missing: "is missing",
    unreadable: "could not be read",
    "unexpected-shape": "has an unexpected format",
  }[result.reason] ?? "could not be loaded";
  console.error(`Cannot start MeteorAgent desktop safely. ${path.join(".next", result.file)} ${detail}.`);
  process.exitCode = 1;
  return false;
}

function preparePreviewSecrets(nextDir) {
  const { ok, reason, file } = rotatePreviewSecrets(nextDir);
  if (ok) return true;

  const detail = {
    missing: "is missing",
    unreadable: "could not be read",
    "unexpected-shape": "has an unexpected format",
    unwritable: "could not be replaced",
  }[reason];
  console.error(
    `Cannot start MeteorAgent safely. ${path.join(".next", file)} ${detail}. ` +
    "Run from a complete installation in a writable directory.",
  );
  process.exitCode = 1;
  return false;
}

if (require.main === module) preparePreviewSecrets(path.join(__dirname, "..", ".next"));

module.exports = {
  PRERENDER_MANIFEST,
  PREVIEW_PROPS,
  rotatePreviewSecrets,
  preparePreviewSecrets,
  installInMemoryPreviewSecrets,
  prepareInMemoryPreviewSecrets,
};
