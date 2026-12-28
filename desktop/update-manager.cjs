"use strict";

/* eslint-disable @typescript-eslint/no-require-imports -- Bundled with the CommonJS desktop entry point. */
const { createHash, randomUUID } = require("node:crypto");
const { createReadStream } = require("node:fs");
const { lstat, mkdir, open, rename, unlink } = require("node:fs/promises");
const { join } = require("node:path");
const { desktopManifestUrl, isNewerStableVersion, parseDesktopInstaller, parseDesktopPatch } = require("./update-manifest.cjs");
const { applyDesktopPatch } = require("./update-patch.cjs");

const manifestLimit = 256 * 1024;
const downloadTimeout = 15 * 60_000;

function updateError(code) {
  return Object.assign(new Error(code), { updateCode: code });
}

async function matchesFile(path, sha256, bytes) {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || (bytes !== undefined && stat.size !== bytes) || stat.size >= 2 * 1024 ** 3) return false;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest("hex") === sha256;
  } catch {
    return false;
  }
}

async function getUpdateResponse(request, url, timeout, contentType, extraHeaders = {}) {
  let response;
  try {
    response = await request(url, {
      cache: "no-store",
      redirect: "error",
      headers: { Accept: contentType, "Accept-Encoding": "identity", ...extraHeaders },
      signal: AbortSignal.timeout(timeout),
    });
  } catch {
    throw updateError("network");
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw updateError("network");
  }
  return response;
}

async function fetchUpdateManifest(request) {
  const response = await getUpdateResponse(
    request,
    desktopManifestUrl,
    10_000,
    "application/json",
    { "Cache-Control": "no-cache", Pragma: "no-cache" },
  );
  const chunks = [];
  let bytes = 0;
  try {
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > manifestLimit) throw updateError("integrity");
      chunks.push(chunk);
    }
  } catch (error) {
    throw error.updateCode ? error : updateError("network");
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw updateError("integrity");
  }
}

async function download(request, entry, destination, onProgress) {
  const response = await getUpdateResponse(request, entry.url, downloadTimeout, "application/octet-stream");
  const declared = response.headers.get("content-length");
  if (declared !== null && Number(declared) !== entry.bytes) {
    await response.body.cancel().catch(() => {});
    throw updateError("integrity");
  }
  let file;
  try {
    file = await open(destination, "wx", 0o600);
  } catch (error) {
    await response.body.cancel().catch(() => {});
    throw error;
  }
  try {
    const hash = createHash("sha256");
    let received = 0;
    for await (const chunk of response.body) {
      received += chunk.length;
      if (received > entry.bytes) throw updateError("integrity");
      await file.writeFile(chunk);
      hash.update(chunk);
      onProgress(received);
    }
    if (received !== entry.bytes || hash.digest("hex") !== entry.sha256) throw updateError("integrity");
    await file.sync();
  } catch (error) {
    await file.close().catch(() => {});
    await unlink(destination).catch(() => {});
    throw error.updateCode || error.code ? error : updateError("network");
  }
  await file.close();
}

function createDesktopUpdater({ platform, currentVersion, userData, supported, runningSessions, prepareInstall,
  onHandoff, request = fetch, log = () => {} }) {
  const cacheDirectory = join(userData, "desktop-update-cache");
  const installerCache = join(cacheDirectory, platform === "macos-arm64" ? "installer.dmg" : "installer.exe");
  let progress = { phase: "idle", downloadedBytes: 0 };
  let task;

  function getProgress() {
    return { ...progress, automaticUpdateSupported: supported };
  }

  async function assertIdle() {
    let running;
    try {
      running = await runningSessions();
    } catch {
      throw updateError("unavailable");
    }
    if (running.length) throw updateError("busy");
  }

  function setDownload(kind, bytes) {
    progress = { ...progress, phase: "downloading", downloadKind: kind, totalBytes: bytes, downloadedBytes: 0 };
  }

  function reportBytes(received) {
    progress.downloadedBytes = received;
  }

  async function obtainInstaller(manifest, installer) {
    await mkdir(cacheDirectory, { recursive: true, mode: 0o700 });
    if (!(await lstat(cacheDirectory)).isDirectory()) throw updateError("install");
    if (await matchesFile(installerCache, installer.sha256, installer.bytes)) {
      progress = { ...progress, phase: "verifying", downloadedBytes: installer.bytes, totalBytes: installer.bytes };
      return installerCache;
    }

    const temporary = join(cacheDirectory, `installer-${randomUUID()}.part`);
    const patch = parseDesktopPatch(manifest, platform, currentVersion, installer);
    try {
      let patched = false;
      if (patch && await matchesFile(installerCache, patch.baseSha256)) {
        const delta = join(cacheDirectory, `delta-${randomUUID()}.part`);
        try {
          setDownload("patch", patch.bytes);
          await download(request, patch, delta, reportBytes);
          progress.phase = "verifying";
          await applyDesktopPatch({ basePath: installerCache, patchPath: delta, outputPath: temporary,
            expectedBytes: installer.bytes, expectedSha256: installer.sha256 });
          patched = true;
        } catch (error) {
          log(`Desktop patch fallback: ${error.message}`);
          await unlink(temporary).catch(() => {});
        } finally {
          await unlink(delta).catch(() => {});
        }
      }
      if (!patched) {
        setDownload("full", installer.bytes);
        await download(request, installer, temporary, reportBytes);
      }
      progress.phase = "verifying";
      await rename(temporary, installerCache);
      return installerCache;
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  async function run(targetVersion) {
    try {
      await assertIdle();
      const manifest = await fetchUpdateManifest(request);
      const installer = parseDesktopInstaller(manifest, platform);
      if (!installer) throw updateError("integrity");
      if (installer.version !== targetVersion) throw updateError("stale");
      if (!installer.automatic) throw updateError("unavailable");
      const path = await obtainInstaller(manifest, installer);
      await assertIdle();
      await prepareInstall(path, installer, assertIdle);
      progress.phase = "preparing-restart";
      onHandoff();
    } catch (error) {
      log(`Desktop update: ${error.stack ?? error.message}`);
      progress = { ...progress, phase: "error", errorCode: error.updateCode ?? "install" };
    }
  }

  function start(targetVersion) {
    if (task || progress.phase === "preparing-restart") return getProgress();
    if (!supported || !isNewerStableVersion(targetVersion, currentVersion)) {
      progress = { phase: "error", downloadedBytes: 0, errorCode: supported ? "stale" : "unavailable" };
      return getProgress();
    }
    progress = { phase: "downloading", targetVersion, downloadedBytes: 0 };
    task = run(targetVersion).finally(() => { task = undefined; });
    return getProgress();
  }

  function restoreResult(result) {
    if (progress.phase === "idle" && result && result.status !== "installed" && result.currentVersion === currentVersion) {
      progress = { phase: "error", targetVersion: result.targetVersion, downloadedBytes: 0,
        errorCode: result.status === "rolled-back" ? "rolled-back" : "install" };
    }
  }

  return { start, getProgress, restoreResult };
}

module.exports = { createDesktopUpdater };
