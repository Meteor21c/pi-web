import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import manager from "../desktop/update-manager.cjs";
import patcher from "../desktop/update-patch.cjs";

const { createDesktopUpdater } = manager;
const { createDesktopPatch } = patcher;
const platform = "macos-arm64";
const currentVersion = "0.2.0";
const version = "0.2.1";
const digest = (value) => createHash("sha256").update(value).digest("hex");

async function fixture({ usePatch = false, corruptPatch = false, corruptInstaller = false, automatic = true, getRunning } = {}) {
  const userData = await mkdtemp(join(tmpdir(), "magent-updater-test-"));
  const base = randomBytes(2 * 1024 * 1024);
  const target = Buffer.from(base);
  target[500_000] ^= 255;
  const installer = { artifact: `MeteorAgent-Desktop-Beta-${version}-macOS-arm64.dmg`, bytes: target.length, sha256: digest(target) };
  const manifest = { version, installers: { [platform]: installer }, ...(automatic ? { desktopUpdaterProtocol: 1 } : {}) };
  const cache = join(userData, "desktop-update-cache");
  const installerPath = join(cache, "installer.dmg");
  let delta;
  let name;
  if (usePatch) {
    await mkdir(cache);
    await writeFile(installerPath, base);
    const targetPath = join(userData, "target.dmg");
    await writeFile(targetPath, target);
    name = `MeteorAgent-Desktop-Beta-${currentVersion}-to-${version}-${platform}.patch`;
    const patchPath = join(userData, name);
    const descriptor = await createDesktopPatch({ basePath: installerPath, targetPath, outputPath: patchPath,
      expectedBytes: installer.bytes, expectedSha256: installer.sha256 });
    assert.ok(descriptor);
    manifest.patches = { [platform]: { [currentVersion]: { artifact: name, ...descriptor } } };
    delta = await readFile(patchPath);
    if (corruptPatch) delta[0] ^= 255;
  }
  const downloads = [];
  let handedOff = false;
  const updater = createDesktopUpdater({ platform, currentVersion, userData, supported: true,
    runningSessions: getRunning ?? (() => Promise.resolve([])),
    request: async (url, options) => {
      assert.equal(options.redirect, "error");
      assert.equal(new URL(url).origin, "https://dl.meteor21c.fun");
      if (url.endsWith("/latest.json")) return Response.json(manifest);
      const artifact = url.split("/").at(-1);
      downloads.push(artifact);
      if (artifact === name) return new Response(delta);
      assert.equal(artifact, installer.artifact);
      return new Response(corruptInstaller ? base : target);
    },
    prepareInstall: async (installerFile, metadata, finalGuard) => {
      assert.equal(digest(await readFile(installerFile)), installer.sha256);
      assert.equal(metadata.version, version);
      await finalGuard();
    },
    onHandoff: () => { handedOff = true; },
  });
  return { updater, downloads, name, installer, handedOff: () => handedOff };
}

async function finish(updater) {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const status = updater.getProgress();
    if (status.phase === "preparing-restart" || status.phase === "error") return status;
    await delay(10);
  }
  assert.fail("Desktop update did not settle");
}

test("a valid patch replaces the cached installer with the verified new installer", async () => {
  const { updater, downloads, name, handedOff } = await fixture({ usePatch: true });
  updater.start(version);
  updater.start(version);
  assert.equal((await finish(updater)).downloadKind, "patch");
  assert.deepEqual(downloads, [name]);
  assert.equal(handedOff(), true);
});

test("corrupt patches fall back to the full installer before handing off", async () => {
  const { updater, downloads, name, installer, handedOff } = await fixture({ usePatch: true, corruptPatch: true });
  updater.start(version);
  assert.equal((await finish(updater)).downloadKind, "full");
  assert.deepEqual(downloads, [name, installer.artifact]);
  assert.equal(handedOff(), true);
});

test("the updater never hands off an invalid installer or a release without native support", async () => {
  for (const options of [{ corruptInstaller: true }, { automatic: false }]) {
    const { updater, downloads, handedOff } = await fixture(options);
    updater.start(version);
    assert.equal((await finish(updater)).errorCode, options.automatic === false ? "unavailable" : "integrity");
    assert.equal(handedOff(), false);
    if (options.automatic === false) assert.deepEqual(downloads, []);
  }
});

test("a task that starts during staging prevents the final handoff", async () => {
  let checks = 0;
  const { updater, handedOff } = await fixture({ getRunning: async () => ++checks === 3 ? ["active-session"] : [] });
  updater.start(version);
  assert.equal((await finish(updater)).errorCode, "busy");
  assert.equal(handedOff(), false);
});
