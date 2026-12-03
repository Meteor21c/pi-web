"use strict";

/* eslint-disable @typescript-eslint/no-require-imports -- Also runs under the bundled Node runtime after Electron exits. */
const { execFile, spawn } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const { constants, createReadStream } = require("node:fs");
const fs = require("node:fs/promises");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { promisify } = require("node:util");

const exec = promisify(execFile);
const APP_ID = "fun.meteor21c.magent.desktop.beta";
const MAC_EXECUTABLE = "Contents/MacOS/Electron";
const WINDOWS_EXECUTABLE = "MeteorAgent Beta.exe";
const WINDOWS_INVENTORY = "meteoragent-install-files.json";
const VERSION = /^\d+\.\d+\.\d+$/;
const TOKEN = /^[a-f0-9-]{36}$/;
const HEALTH_TIMEOUT = 90_000;
const startupToken = process.env.METEORAGENT_DESKTOP_UPDATE_TOKEN;
const startupVersion = process.env.METEORAGENT_DESKTOP_UPDATE_VERSION;
delete process.env.METEORAGENT_DESKTOP_UPDATE_TOKEN;
delete process.env.METEORAGENT_DESKTOP_UPDATE_VERSION;

const stateDir = (userData) => path.join(userData, "desktop-updates");
const resultFile = (userData) => path.join(stateDir(userData), "last-result.json");

async function readJSON(file) {
  return JSON.parse(await fs.readFile(file, "utf8"));
}

async function readIfPresent(file) {
  try {
    return await readJSON(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function writeJSON(file, data) {
  const temporary = `${file}.${randomUUID()}.pending`;
  await fs.writeFile(temporary, JSON.stringify(data), { mode: 0o600, flag: "wx" });
  await fs.rename(temporary, file);
}

async function writeResult(options, status, message) {
  const { userData, targetVersion, currentVersion } = options;
  await writeJSON(resultFile(userData), {
    status, targetVersion, currentVersion, time: Date.now(), ...(message ? { message } : {}),
  });
}

async function assertRegular(file) {
  const stat = await fs.lstat(file);
  if (!stat.isFile()) throw new Error("安装文件无效。");
  return stat;
}

async function assertDirectory(directory) {
  if (!(await fs.lstat(directory)).isDirectory()) throw new Error("安装目录无效。");
}

async function fileHash(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function verifyInstaller({ installerPath, bytes, sha256 }) {
  const stat = await assertRegular(installerPath);
  if (stat.size !== bytes || !/^[a-f0-9]{64}$/.test(sha256) || await fileHash(installerPath) !== sha256) {
    throw new Error("安装包校验失败。");
  }
}

function containsPath(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

async function validateWindowsInventory(directory, { allowPreviousRuntime = false } = {}) {
  const manifestPath = path.join(directory, WINDOWS_INVENTORY);
  await assertRegular(manifestPath);
  const expected = await readJSON(manifestPath);
  const expectedFiles = new Set(Array.isArray(expected) && expected.every((name) => typeof name === "string")
    ? [...expected, WINDOWS_INVENTORY] : []);
  const files = new Set();
  let valid = expectedFiles.size > 1;
  let hasAdditionalRuntimeFiles = false;
  for (const entry of await fs.readdir(directory, { withFileTypes: true, recursive: true })) {
    if (entry.isDirectory()) continue;
    const relative = path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join("/");
    if (!entry.isFile()) valid = false;
    else if (expectedFiles.has(relative)) files.add(relative);
    else if (allowPreviousRuntime && /^resources\/runtime\/webagent\/(?:\.next|node_modules)\//.test(relative)) hasAdditionalRuntimeFiles = true;
    else valid = false;
  }
  if (!valid || files.size !== expectedFiles.size) {
    throw Object.assign(new Error("安装目录中有额外文件。请使用安装包手动更新。"), { updateCode: "unavailable" });
  }
  return { hasAdditionalRuntimeFiles };
}

async function checkInstall(directory, platform, version, options) {
  await assertDirectory(directory);
  const mac = platform === "macos-arm64";
  const executable = path.join(directory, mac ? MAC_EXECUTABLE : WINDOWS_EXECUTABLE);
  const resources = path.join(directory, mac ? "Contents/Resources" : "resources");
  await assertRegular(executable);
  const shell = await readJSON(path.join(resources, "app", "package.json"));
  const runtime = await readJSON(path.join(resources, "runtime", "webagent", "package.json"));
  if (shell.name !== "meteoragent-desktop-beta" || shell.version !== version || runtime.version !== version) {
    throw new Error("安装目录中的应用版本不匹配。");
  }
  return mac ? null : validateWindowsInventory(directory, options);
}

async function checkMacIdentity(directory, version) {
  const plist = path.join(directory, "Contents", "Info.plist");
  for (const [key, expected] of [["CFBundleIdentifier", APP_ID], ["CFBundleShortVersionString", version], ["CFBundleExecutable", "Electron"]]) {
    const { stdout } = await exec("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", plist], { timeout: 10_000 });
    if (stdout.trim() !== expected) throw new Error("安装包中的应用标识或版本不匹配。");
  }
}

async function stageMac(options) {
  const mount = path.join(options.job, "mounted");
  await fs.mkdir(mount, { mode: 0o700 });
  try {
    await exec("/usr/bin/hdiutil", ["attach", "-readonly", "-nobrowse", "-mountpoint", mount, options.installerPath], { timeout: 120_000 });
    const source = path.join(mount, "MeteorAgent Beta.app");
    await checkInstall(source, options.platform, options.targetVersion);
    await checkMacIdentity(source, options.targetVersion);
    await exec("/usr/bin/ditto", [source, options.candidate], { timeout: 180_000 });
    await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", options.candidate], { timeout: 60_000 });
  } finally {
    await exec("/usr/bin/hdiutil", ["detach", mount], { timeout: 30_000 }).catch(() => {});
    await fs.rmdir(mount).catch(() => {});
  }
}

async function stageWindows(options) {
  const { installerPath, candidate } = options;
  await fs.mkdir(candidate, { mode: 0o700 });
  await fs.writeFile(path.join(candidate, ".meteoragent-stage"), "", { flag: "wx", mode: 0o600 });
  // NSIS reads /D= from the raw command line, with no quotes, as its final option.
  const child = spawn(installerPath, ["/S", "/METEORAGENTSTAGE=1", `/D=${candidate}`], {
    argv0: `"${installerPath}"`, windowsVerbatimArguments: true, windowsHide: true, stdio: "ignore",
    cwd: options.job,
  });
  const timeout = setTimeout(() => child.kill(), 180_000);
  try {
    await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error("Windows 安装包解包失败。"));
      });
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function waitFor(check, timeout, message) {
  const deadline = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(150);
  } while (Date.now() < deadline);
  throw new Error(message);
}

function isAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

async function waitForShutdown(pids, timeout) {
  await waitFor(() => pids.every((pid) => !isAlive(pid)), timeout, "旧版应用仍在运行，更新已暂停。");
}

async function moveInstallation(source, target) {
  const deadline = Date.now() + 8_000;
  while (true) {
    try {
      await fs.rename(source, target);
      return;
    } catch (error) {
      if (process.platform !== "win32" || !["EACCES", "EPERM", "EBUSY"].includes(error.code) || Date.now() >= deadline) throw error;
      await delay(250);
    }
  }
}

async function discardStagedDirectory(directory, device) {
  const stat = await fs.lstat(directory);
  if (stat.dev !== device) throw new Error("更新临时目录包含其他卷。");
  if (!stat.isDirectory()) {
    await fs.unlink(directory);
    return;
  }
  const canonical = await fs.realpath(directory);
  if (path.relative(directory, canonical)) throw new Error("更新临时目录不是预期路径。");
  for (const entry of await fs.readdir(directory)) {
    await discardStagedDirectory(path.join(directory, entry), device);
  }
  await fs.rmdir(directory);
}

async function discardOwnDirectory(directory) {
  await assertDirectory(directory);
  await discardStagedDirectory(directory, (await fs.lstat(directory)).dev);
}

async function copyHelperNode(nodeExecutable, job, userData) {
  const target = path.join(job, path.basename(nodeExecutable));
  if (process.platform !== "win32") {
    await fs.copyFile(nodeExecutable, target, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
    return target;
  }
  // Windows locks a running executable. Use one reusable copy outside the job.
  const cache = path.join(stateDir(userData), "helper-node.exe");
  const cachedHash = await assertRegular(cache).then(() => fileHash(cache)).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (cachedHash !== await fileHash(nodeExecutable)) {
    await fs.copyFile(nodeExecutable, target, constants.COPYFILE_EXCL);
    await fs.rename(target, cache);
  }
  return cache;
}

function launch(directory, options, updating) {
  const { platform, relaunchArgs, token, targetVersion } = options;
  const executable = path.join(directory, platform === "macos-arm64" ? MAC_EXECUTABLE : WINDOWS_EXECUTABLE);
  const child = spawn(executable, relaunchArgs, {
    cwd: directory, detached: true, stdio: "ignore",
    env: {
      ...process.env,
      ...(updating ? { METEORAGENT_DESKTOP_UPDATE_TOKEN: token, METEORAGENT_DESKTOP_UPDATE_VERSION: targetVersion } : {}),
    },
  });
  // A launch error is handled by the caller via this Promise.
  const started = new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  child.unref();
  return { child, started };
}

// Activate only fully staged installations. Each rename stays on the install volume.
async function activate(options) {
  await moveInstallation(options.installDirectory, options.previous);
  try {
    await moveInstallation(options.candidate, options.installDirectory);
  } catch (error) {
    await moveInstallation(options.previous, options.installDirectory);
    throw error;
  }
}

async function runHelper(options) {
  const { job, targetVersion, currentVersion, platform, installDirectory, candidate, previous, lockFile } = options;
  let armed = false;
  let activated = false;
  let app;
  try {
    await writeJSON(path.join(job, "helper-ready.json"), { pid: process.pid });
    await waitFor(() => readIfPresent(path.join(job, "armed.json")), 30_000, "应用取消了更新。");
    armed = true;
    await waitForShutdown([options.appPid, options.backendPid], 30_000);
    const previousInventory = await checkInstall(installDirectory, platform, currentVersion, { allowPreviousRuntime: true });
    if (platform === "macos-arm64") {
      await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", installDirectory], { timeout: 60_000 });
    }
    await checkInstall(candidate, platform, targetVersion);
    await activate(options);
    activated = true;
    const launched = launch(installDirectory, options, true);
    app = launched.child;
    await launched.started;
    await waitFor(async () => {
      if (app.exitCode !== null || app.signalCode !== null) throw new Error("新版应用启动失败。");
      const ready = await readIfPresent(path.join(job, "startup-ready.json"));
      return ready?.version === targetVersion && ready.pid === app.pid;
    }, HEALTH_TIMEOUT, "新版应用启动超时。");
    await writeResult(options, "installed").catch(() => {});
    // The old app is disposable only after the replacement finished startup.
    if (!previousInventory?.hasAdditionalRuntimeFiles) await discardOwnDirectory(path.dirname(previous)).catch(() => {});
    await discardOwnDirectory(job).catch(() => {});
  } catch (error) {
    if (!armed) return;
    const message = error instanceof Error ? error.message : String(error);
    try {
      if (activated) {
        if (app && app.exitCode === null && app.signalCode === null) {
          app.kill("SIGTERM");
          await waitForShutdown([app.pid], 5_000);
        }
        await moveInstallation(installDirectory, candidate);
        await moveInstallation(previous, installDirectory);
      }
      await writeResult(options, activated ? "rolled-back" : "failed", message);
      if (!isAlive(options.appPid)) await launch(installDirectory, options, false).started;
    } catch (recoveryError) {
      // Leave both staged copies reachable for manual recovery if file locks prevent a rollback.
      const detail = recoveryError instanceof Error ? recoveryError.message : String(recoveryError);
      await writeResult(options, "failed", `${message}\n${detail}`).catch(() => {});
    }
  } finally {
    if (armed || !isAlive(options.appPid)) await fs.unlink(lockFile).catch(() => {});
  }
}

async function prepareDesktopInstall(input) {
  const { platform, installerPath, currentVersion, targetVersion, nodeExecutable, beforeHandoff } = input;
  if ((platform !== "macos-arm64" && platform !== "windows-x64") ||
      !VERSION.test(currentVersion) || !VERSION.test(targetVersion) ||
      input.appPid !== process.pid || !Array.isArray(input.relaunchArgs)) {
    throw new Error("更新参数无效。");
  }
  await assertDirectory(input.installDirectory);
  const installDirectory = await fs.realpath(input.installDirectory);
  const userData = await fs.realpath(input.userData);
  const parent = path.dirname(installDirectory);
  if (parent === installDirectory || containsPath(installDirectory, userData) ||
      containsPath(installDirectory, await fs.realpath(installerPath))) {
    throw Object.assign(new Error("当前安装位置不支持自动更新。"), { updateCode: "unavailable" });
  }
  await fs.access(parent, constants.W_OK).catch(() => {
    throw Object.assign(new Error("当前安装位置不支持自动更新。"), { updateCode: "unavailable" });
  });
  await checkInstall(installDirectory, platform, currentVersion, { allowPreviousRuntime: true });
  if (platform === "macos-arm64") await checkMacIdentity(installDirectory, currentVersion);
  await verifyInstaller(input);
  await fs.mkdir(stateDir(userData), { recursive: true, mode: 0o700 });
  await assertDirectory(stateDir(userData));
  const token = randomUUID();
  const job = path.join(stateDir(userData), token);
  await fs.mkdir(job, { mode: 0o700 });
  const lockId = createHash("sha256").update(process.platform === "win32" ? installDirectory.toLowerCase() : installDirectory).digest("hex").slice(0, 16);
  const lockFile = path.join(parent, `.meteoragent-update-${lockId}.lock`);
  const lock = await fs.open(lockFile, "wx", 0o600);
  await lock.close();
  let helper;
  let handedOff = false;
  let staging;
  try {
    staging = await fs.mkdtemp(path.join(parent, ".meteoragent-update-"));
    const candidate = path.join(staging, platform === "macos-arm64" ? "candidate.app" : "candidate");
    const previous = path.join(staging, platform === "macos-arm64" ? "previous.app" : "previous");
    const options = { ...input, userData, installDirectory, job, token, candidate, previous, lockFile };
    await (platform === "macos-arm64" ? stageMac(options) : stageWindows(options));
    await checkInstall(candidate, platform, targetVersion);
    const helperNode = await copyHelperNode(nodeExecutable, job, userData);
    const helperScript = path.join(job, "update-apply.cjs");
    await fs.copyFile(__filename, helperScript, constants.COPYFILE_EXCL);
    const payload = path.join(job, "arguments.json");
    await fs.writeFile(payload, JSON.stringify(options), { flag: "wx", mode: 0o600 });
    helper = spawn(helperNode, [helperScript, payload], { cwd: job, detached: true, stdio: "ignore", windowsHide: true });
    let launchError;
    helper.on("error", (error) => { launchError = error; });
    helper.unref();
    await waitFor(async () => {
      if (launchError) throw launchError;
      if (helper.exitCode !== null || helper.signalCode !== null) throw new Error("更新程序提前退出。");
      const ready = await readIfPresent(path.join(job, "helper-ready.json"));
      return ready?.pid === helper.pid;
    }, 10_000, "更新程序启动超时。");
    await beforeHandoff?.();
    await writeJSON(path.join(job, "armed.json"), { pid: process.pid });
    handedOff = true;
  } finally {
    if (!handedOff) {
      helper?.kill();
      if (staging) await discardOwnDirectory(staging).catch(() => {});
      await discardOwnDirectory(job).catch(() => {});
      await fs.unlink(lockFile).catch(() => {});
    }
  }
}

async function signalDesktopUpdateReady({ userData, version }) {
  if (!TOKEN.test(startupToken ?? "") || version !== startupVersion) return;
  const folder = path.join(stateDir(userData), startupToken);
  if (!(await readIfPresent(path.join(folder, "armed.json")))) return;
  await writeJSON(path.join(folder, "startup-ready.json"), { version, pid: process.pid });
}

function readDesktopUpdateResult(userData) {
  return readIfPresent(resultFile(userData));
}

module.exports = { prepareDesktopInstall, signalDesktopUpdateReady, readDesktopUpdateResult, validateWindowsInventory, activate };

if (require.main === module && process.argv.length === 3) {
  void readJSON(process.argv[2]).then(runHelper).catch(() => { process.exitCode = 1; });
}
