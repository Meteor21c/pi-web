import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import {
  activate, readDesktopUpdateResult, validateWindowsInventory,
} from "../desktop/update-apply.cjs";

const exec = promisify(execFile);
const script = fileURLToPath(new URL("../desktop/update-apply.cjs", import.meta.url));

async function writeWindowsApp(directory, version) {
  await mkdir(join(directory, "resources", "app"), { recursive: true });
  await mkdir(join(directory, "resources", "runtime", "webagent"), { recursive: true });
  await writeFile(join(directory, "MeteorAgent Beta.exe"), "app");
  await writeFile(join(directory, "resources", "app", "package.json"), JSON.stringify({ name: "meteoragent-desktop-beta", version }));
  await writeFile(join(directory, "resources", "runtime", "webagent", "package.json"), JSON.stringify({ version }));
  await writeFile(join(directory, "meteoragent-install-files.json"), JSON.stringify([
    "MeteorAgent Beta.exe", "resources/app/package.json", "resources/runtime/webagent/package.json",
  ]));
}

test("Windows update refuses to move custom directories that contain unrelated files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "magent-inventory-test-"));
  await writeWindowsApp(directory, "1.0.0");
  await validateWindowsInventory(directory);
  const userFile = join(directory, "resources", "personal notes.txt");
  await writeFile(userFile, "preserve this");
  await assert.rejects(() => validateWindowsInventory(directory), /额外文件/);
  assert.equal(await readFile(userFile, "utf8"), "preserve this");
});

test("a legacy overlay may retain old runtime files without accepting them in a new install", async () => {
  const directory = await mkdtemp(join(tmpdir(), "magent-legacy-overlay-"));
  await writeWindowsApp(directory, "1.0.0");
  const stale = join(directory, "resources", "runtime", "webagent", ".next", "static", "chunks");
  await mkdir(stale, { recursive: true });
  await writeFile(join(stale, "previous-release.js"), "old generated asset");
  await assert.rejects(() => validateWindowsInventory(directory), /额外文件/);
  assert.deepEqual(await validateWindowsInventory(directory, { allowPreviousRuntime: true }), { hasAdditionalRuntimeFiles: true });
  await writeFile(join(directory, "resources", "personal notes.txt"), "preserve this");
  await assert.rejects(() => validateWindowsInventory(directory, { allowPreviousRuntime: true }), /额外文件/);
});

test("failed activation restores the original install path", async () => {
  const directory = await mkdtemp(join(tmpdir(), "magent-swap-test-"));
  const installDirectory = join(directory, "MeteorAgent custom install");
  await writeWindowsApp(installDirectory, "1.0.0");
  await assert.rejects(() => activate({
    installDirectory,
    previous: join(directory, "previous"),
    candidate: join(directory, "missing-candidate"),
  }), { code: "ENOENT" });
  await validateWindowsInventory(installDirectory);
});

async function writeMacFixture(directory, version, userData, shouldStart) {
  const contents = join(directory, "Contents");
  const resources = join(contents, "Resources");
  const executable = join(contents, "MacOS", "Electron");
  await mkdir(join(resources, "app"), { recursive: true });
  await mkdir(join(resources, "runtime", "webagent"), { recursive: true });
  await mkdir(join(contents, "MacOS"), { recursive: true });
  await writeFile(join(resources, "app", "package.json"), JSON.stringify({
    name: "meteoragent-desktop-beta", version,
  }));
  await writeFile(join(resources, "runtime", "webagent", "package.json"), JSON.stringify({ version }));
  await writeFile(join(contents, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>fun.meteor21c.magent.desktop.beta</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
<key>CFBundleExecutable</key><string>Electron</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>`);
  await writeFile(executable, `#!${process.execPath}
const { signalDesktopUpdateReady } = require(${JSON.stringify(script)});
const { writeFile } = require("node:fs/promises");
const userData = ${JSON.stringify(userData)};
const version = ${JSON.stringify(version)};
if (!${shouldStart}) process.exit(1);
void signalDesktopUpdateReady({ userData, version }).then(() => writeFile(userData + "/launched-" + version, "ok"));
setTimeout(() => {}, 700);
`, { mode: 0o755 });
  await exec("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", directory]);
}

function awaitChild(child) {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`Fixture exited with ${code}`)));
  });
}

for (const shouldStart of [true, false]) {
  test(`macOS updater ${shouldStart ? "installs" : "rolls back"} an isolated signed fixture`, {
    skip: process.platform !== "darwin",
    timeout: 60_000,
  }, async () => {
    const directory = await mkdtemp(join(tmpdir(), "magent-dmg-update-test-"));
    const installDirectory = join(directory, "Installed Fixture.app");
    const userData = join(directory, "user profile");
    await mkdir(userData);
    const image = join(directory, "image");
    await writeMacFixture(installDirectory, "1.0.0", userData, true);
    await writeMacFixture(join(image, "MeteorAgent Beta.app"), "1.0.1", userData, shouldStart);
    const installerPath = join(directory, "candidate.dmg");
    await exec("/usr/bin/hdiutil", ["create", "-srcfolder", image, "-volname", "Fixture", "-format", "UDZO", installerPath]);
    const installer = await readFile(installerPath);
    const runner = join(directory, "prepare.cjs");
    await writeFile(runner, `
const { prepareDesktopInstall } = require(${JSON.stringify(script)});
prepareDesktopInstall({
  ...${JSON.stringify({
    platform: "macos-arm64", currentVersion: "1.0.0", targetVersion: "1.0.1",
    installDirectory, userData, nodeExecutable: process.execPath, installerPath,
    bytes: installer.length, sha256: createHash("sha256").update(installer).digest("hex"),
    relaunchArgs: [],
  })}, appPid: process.pid,
}).catch((error) => { console.error(error); process.exitCode = 1; });
`);
    // Homebrew Node resolves its dylib beside the original executable. The
    // published desktop bundle uses the standalone Node distribution.
    const dylibPath = [join(dirname(process.execPath), "..", "lib"), process.env.DYLD_LIBRARY_PATH].filter(Boolean).join(delimiter);
    await awaitChild(spawn(process.execPath, [runner], {
      stdio: "inherit", env: { ...process.env, DYLD_LIBRARY_PATH: dylibPath },
    }));
    const deadline = Date.now() + 20_000;
    let result;
    while (Date.now() < deadline && !(result = await readDesktopUpdateResult(userData))) await delay(100);
    assert.equal(result?.status, shouldStart ? "installed" : "rolled-back");
    const installedVersion = shouldStart ? "1.0.1" : "1.0.0";
    assert.equal(JSON.parse(await readFile(join(installDirectory, "Contents", "Resources", "app", "package.json"))).version, installedVersion);
    const launchMarker = join(userData, `launched-${installedVersion}`);
    while (Date.now() < deadline && !(await readFile(launchMarker, "utf8").catch(() => ""))) await delay(100);
    assert.equal(await readFile(launchMarker, "utf8"), "ok");
  });
}
