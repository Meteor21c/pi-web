import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  PRERENDER_MANIFEST,
  PREVIEW_PROPS,
  installInMemoryPreviewSecrets,
  rotatePreviewSecrets,
} = require("../bin/rotate-preview-secrets.js");
const { loadManifest } = require("next/dist/server/load-manifest.external.js");

function writePreviewFixture(nextDir, secrets) {
  fs.mkdirSync(path.join(nextDir, "server"), { recursive: true });
  fs.writeFileSync(
    path.join(nextDir, PRERENDER_MANIFEST),
    JSON.stringify({ version: 4, preview: secrets, routes: {} }),
  );
  fs.writeFileSync(
    path.join(nextDir, PREVIEW_PROPS),
    JSON.stringify({ ...secrets, extra: true }),
  );
}

test("rotates both Next.js preview manifests with one shared set of fresh secrets", (t) => {
  const nextDir = fs.mkdtempSync(path.join(os.tmpdir(), "magent-preview-secrets-"));
  t.after(() => fs.rmSync(nextDir, { recursive: true, force: true }));
  const initial = {
    previewModeId: "fixed-build-id",
    previewModeSigningKey: "fixed-signing-key",
    previewModeEncryptionKey: "fixed-encryption-key",
  };
  writePreviewFixture(nextDir, initial);

  assert.deepEqual(rotatePreviewSecrets(nextDir), { ok: true });

  const manifest = JSON.parse(fs.readFileSync(path.join(nextDir, PRERENDER_MANIFEST), "utf8"));
  const props = JSON.parse(fs.readFileSync(path.join(nextDir, PREVIEW_PROPS), "utf8"));
  assert.notEqual(manifest.preview.previewModeId, initial.previewModeId);
  assert.notEqual(manifest.preview.previewModeSigningKey, initial.previewModeSigningKey);
  assert.notEqual(manifest.preview.previewModeEncryptionKey, initial.previewModeEncryptionKey);
  assert.equal(props.previewModeId, manifest.preview.previewModeId);
  assert.equal(props.previewModeSigningKey, manifest.preview.previewModeSigningKey);
  assert.equal(props.previewModeEncryptionKey, manifest.preview.previewModeEncryptionKey);
  assert.equal(props.extra, true);
});

test("fails closed when either preview manifest is missing or malformed", (t) => {
  const nextDir = fs.mkdtempSync(path.join(os.tmpdir(), "magent-preview-missing-"));
  t.after(() => fs.rmSync(nextDir, { recursive: true, force: true }));

  assert.deepEqual(rotatePreviewSecrets(nextDir), {
    ok: false,
    reason: "missing",
    file: PRERENDER_MANIFEST,
  });

  fs.writeFileSync(path.join(nextDir, PRERENDER_MANIFEST), JSON.stringify({ preview: { previewModeId: "only-one" } }));
  assert.deepEqual(rotatePreviewSecrets(nextDir), {
    ok: false,
    reason: "unexpected-shape",
    file: PRERENDER_MANIFEST,
  });
});

test("rotates preview secrets in memory for read-only desktop app bundles without modifying disk", (t) => {
  const nextDir = fs.mkdtempSync(path.join(os.tmpdir(), "magent-preview-ro-"));
  t.after(() => {
    fs.chmodSync(path.join(nextDir, "server"), 0o755);
    fs.chmodSync(nextDir, 0o755);
    fs.rmSync(nextDir, { recursive: true, force: true });
  });
  const initial = {
    previewModeId: "baked-desktop-id",
    previewModeSigningKey: "baked-signing-key",
    previewModeEncryptionKey: "baked-encryption-key",
  };
  writePreviewFixture(nextDir, initial);
  const manifestPath = path.join(nextDir, PRERENDER_MANIFEST);
  const propsPath = path.join(nextDir, PREVIEW_PROPS);
  const origManifestRaw = fs.readFileSync(manifestPath, "utf8");
  const origPropsRaw = fs.readFileSync(propsPath, "utf8");

  // Lock directories read-only like a signed macOS .app bundle
  fs.chmodSync(path.join(nextDir, "server"), 0o555);
  fs.chmodSync(nextDir, 0o555);

  const installed = installInMemoryPreviewSecrets(nextDir);
  assert.equal(installed.ok, true);
  t.after(() => installed.restore());

  const loadedManifest = loadManifest(manifestPath, false);
  const loadedProps = loadManifest(propsPath, false);
  assert.notEqual(loadedManifest.preview.previewModeId, initial.previewModeId);
  assert.equal(loadedManifest.preview.previewModeId, loadedProps.previewModeId);
  assert.equal(loadedManifest.preview.previewModeSigningKey, loadedProps.previewModeSigningKey);
  assert.equal(loadedManifest.preview.previewModeEncryptionKey, loadedProps.previewModeEncryptionKey);
  assert.equal(loadedProps.extra, true);

  // Restore fs hooks and verify on-disk files in the signed bundle were untouched.
  installed.restore();
  assert.equal(fs.readFileSync(manifestPath, "utf8"), origManifestRaw);
  assert.equal(fs.readFileSync(propsPath, "utf8"), origPropsRaw);
});
