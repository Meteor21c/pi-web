"use strict";

/* eslint-disable @typescript-eslint/no-require-imports -- The desktop entry point is CommonJS. */
const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, session, shell } = require("electron");
const { fork } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { createWriteStream, existsSync, mkdirSync } = require("node:fs");
const { homedir } = require("node:os");
const { delimiter, dirname, join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { createSessionStorage } = require("./session-storage.cjs");
const { hasClipboardFiles, readClipboardFiles } = require("./clipboard-files.cjs");
const { createDesktopUpdater } = require("./update-manager.cjs");
const { desktopManifestUrl, isNewerStableVersion, parseDesktopInstaller } = require("./update-manifest.cjs");
const { prepareDesktopInstall, readDesktopUpdateResult, signalDesktopUpdateReady } = require("./update-apply.cjs");
const { mergeLoginShellEnv, resolveMacLoginShellEnv } = require("./shell-env.cjs");
const {
  DEFAULT_PORT,
  findAvailablePort,
  isPortAvailable,
  readDesktopSettings,
  writeDesktopSettings,
} = require("./desktop-settings.cjs");

const title = "MeteorAgent Beta";
const appId = "fun.meteor21c.magent.desktop.beta";
const onWindows = process.platform === "win32";
const onMac = process.platform === "darwin";
const host = "127.0.0.1";
let desktopSettings = readDesktopSettings(app.getPath("userData"));
let port = desktopSettings.port;
let origin = `http://${host}:${port}`;
let cachedLoginShellEnv = null;

function setActivePort(nextPort) {
  port = nextPort;
  origin = `http://${host}:${port}`;
}
const webSessionCookie = "pi_web_session";
const nodeRoot = join(process.resourcesPath, "runtime", "node");
const nodeDirectory = onWindows ? nodeRoot : join(nodeRoot, "bin");
const nodeExecutable = join(nodeDirectory, onWindows ? "node.exe" : "node");
const packageDirectory = join(process.resourcesPath, "runtime", "webagent");
const desktopIcon = join(__dirname, "magent-desktop.png");

if (onWindows) app.setAppUserModelId(appId);

const profilePath = app.commandLine.getSwitchValue("user-data-dir");
if (profilePath) {
  mkdirSync(profilePath, { recursive: true, mode: 0o700 });
  app.setPath("userData", profilePath);
}

const agentDir = resolve(process.env.PI_CODING_AGENT_DIR?.replace(/^~(?=$|[/\\])/, homedir()) || join(homedir(), ".pi", "agent"));
const installDirectory = onWindows ? dirname(process.execPath) : resolve(process.resourcesPath, "../..");
const sessionStorage = createSessionStorage(app.getPath("userData"), join(agentDir, "sessions"), installDirectory);
const desktopPlatform = onWindows ? "windows-x64" : "macos-arm64";

let mainWindow;
let backend;
let log;
let logPath;
let authenticated = false;
let quitting = false;
let sessionStorageChanging = false;
let updateHandoff = false;
const pendingWrites = new Set();

const desktopUpdater = createDesktopUpdater({
  platform: desktopPlatform,
  currentVersion: app.getVersion(),
  userData: app.getPath("userData"),
  // The macOS bundle keeps Electron's original executable name.
  supported: __dirname === join(process.resourcesPath, "app") && existsSync(nodeExecutable)
    && ((onMac && process.arch === "arm64") || (onWindows && process.arch === "x64")),
  runningSessions: runningUpdateSessions,
  prepareInstall: async (installerPath, installer, assertIdle) => {
    try {
      await prepareDesktopInstall({
        platform: desktopPlatform,
        installerPath,
        installDirectory,
        nodeExecutable,
        appPid: process.pid,
        backendPid: backend?.pid,
        userData: app.getPath("userData"),
        currentVersion: app.getVersion(),
        targetVersion: installer.version,
        relaunchArgs: profilePath ? [`--user-data-dir=${profilePath}`] : [],
        sha256: installer.sha256,
        bytes: installer.bytes,
        beforeHandoff: async () => {
          updateHandoff = true;
          if (pendingWrites.size || sessionStorageChanging || quitting) throw Object.assign(new Error("busy"), { updateCode: "busy" });
          await assertIdle();
        },
      });
    } catch (error) {
      updateHandoff = false;
      throw error;
    }
  },
  onHandoff: () => app.quit(),
  log: (message) => log?.write(`\n${message}\n`),
});

async function runningUpdateSessions() {
  if (!authenticated || !backend?.connected || quitting) throw new Error("Desktop service is unavailable");
  const [cookie] = await session.defaultSession.cookies.get({ url: origin, name: webSessionCookie });
  if (!cookie) throw new Error("Desktop service is not authenticated");
  const response = await fetch(`${origin}/api/app-update/install`, {
    headers: { Cookie: `${webSessionCookie}=${cookie.value}` },
    redirect: "error",
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error(`Desktop session status returned HTTP ${response.status}`);
  const { runningSessionIds } = await response.json();
  if (!Array.isArray(runningSessionIds) || !runningSessionIds.every((id) => typeof id === "string")) {
    throw new Error("Invalid desktop session status");
  }
  return runningSessionIds;
}

function parseUrl(value) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function isLocal(value) {
  const url = parseUrl(value);
  return url?.protocol === "http:" && url.origin === origin && !url.username && !url.password;
}

function openWebLink(value) {
  const url = parseUrl(value);
  if (url && !url.username && !url.password && !isLocal(url.href) && ["https:", "http:"].includes(url.protocol)) {
    void shell.openExternal(url.href).catch((error) => log?.write(`Open link: ${error.code ?? "failed"}\n`));
  }
}

function protectWindow(window) {
  const { webContents } = window;
  webContents.on("context-menu", (_event, params) => {
    // A page-handled contextmenu (for example the file actions) cancels the
    // Chromium default, so only unhandled requests arrive here.
    if (!params.frame || params.frame !== webContents.mainFrame || !isLocal(params.frame.url)) return;
    const flags = params.editFlags;
    const locale = app.getLocale().toLowerCase();
    const labels = locale.startsWith("zh")
      ? /(?:hant|tw|hk|mo)/.test(locale)
        ? ["復原", "重做", "剪下", "複製", "貼上", "全選"]
        : ["撤销", "重做", "剪切", "复制", "粘贴", "全选"]
      : ["Undo", "Redo", "Cut", "Copy", "Paste", "Select All"];
    const [undo, redo, cut, copy, paste, selectAll] = labels;
    const items = params.isEditable ? [
      { role: "undo", label: undo, enabled: flags.canUndo },
      { role: "redo", label: redo, enabled: flags.canRedo },
      { type: "separator" },
      { role: "cut", label: cut, enabled: flags.canCut },
      { role: "copy", label: copy, enabled: flags.canCopy },
      { role: "paste", label: paste, enabled: flags.canPaste },
      { type: "separator" },
      { role: "selectAll", label: selectAll, enabled: flags.canSelectAll },
    ] : params.selectionText && flags.canCopy ? [{ role: "copy", label: copy }] : [];
    if (items.length) Menu.buildFromTemplate(items).popup({ window, frame: params.frame, x: params.x, y: params.y });
  });
  webContents.on("will-navigate", (event) => {
    if (isLocal(event.url)) return;
    event.preventDefault();
    openWebLink(event.url);
  });
  webContents.on("will-redirect", (event) => {
    if (event.isMainFrame && !isLocal(event.url)) event.preventDefault();
  });
  webContents.on("will-attach-webview", (event) => event.preventDefault());
  webContents.setWindowOpenHandler(({ url, referrer, postBody }) => {
    if (postBody) return { action: "deny" };
    if (!isLocal(referrer.url) && referrer.url !== "") return { action: "deny" };
    if (url === "about:blank") {
      // RelayBrowserLogin opens a blank tab synchronously, then navigates it
      // after it receives the one-time verification link from the relay.
      return { action: "allow", overrideBrowserWindowOptions: { show: false, parent: window } };
    }
    openWebLink(url);
    return { action: "deny" };
  });
  webContents.on("did-create-window", (popup) => {
    const cleanup = setTimeout(() => popup.destroy(), 30_000);
    popup.once("closed", () => clearTimeout(cleanup));
    popup.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    const redirectLogin = (event) => {
      if (event.url === "about:blank") return;
      event.preventDefault();
      openWebLink(event.url);
      popup.destroy();
    };
    popup.webContents.on("will-navigate", redirectLogin);
    popup.webContents.on("will-redirect", redirectLogin);
  });
}

async function showWindow() {
  if (!authenticated || quitting) return;
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    return;
  }
  const window = new BrowserWindow({
    title,
    icon: desktopIcon,
    width: 1280,
    height: 860,
    minWidth: 680,
    minHeight: 480,
    show: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      preload: join(__dirname, "preload.cjs"),
    },
  });
  mainWindow = window;
  window.on("closed", () => { mainWindow = undefined; });
  window.on("page-title-updated", (event) => event.preventDefault());
  protectWindow(window);
  await Promise.race([
    window.loadURL(origin),
    delay(15_000, undefined, { ref: false }).then(() => { throw new Error("界面加载超时。"); }),
  ]);
  if (!window.isDestroyed()) window.show();
}

async function authenticateBackend(password) {
  const end = Date.now() + 30_000;
  while (Date.now() < end && backend.exitCode === null && backend.signalCode === null && !quitting) {
    const response = await fetch(`${origin}/api/web-auth`, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ password }),
      signal: AbortSignal.timeout(2_000),
    }).catch(() => null);
    const cookie = response?.headers.get("set-cookie")?.match(/^pi_web_session=(v1\.[\da-f.]+);/i);
    if (response?.ok && cookie) {
      await session.defaultSession.cookies.set({
        url: origin,
        name: webSessionCookie,
        value: cookie[1],
        httpOnly: true,
        sameSite: "strict",
        path: "/",
      });
      return;
    }
    await delay(250);
  }
  throw new Error("无法连接本地服务。");
}

function serverEnvironment(password, storage) {
  const env = mergeLoginShellEnv(process.env, cachedLoginShellEnv, {
    onWindows,
    onMac,
    nodeDirectory,
    delimiter,
  });
  return {
    ...env,
    NODE_ENV: "production",
    NEXT_TELEMETRY_DISABLED: "1",
    PI_WEB_HOSTNAME: host,
    METEORAGENT_LAUNCH_HOSTNAME: host,
    PI_WEB_PASSWORD: password,
    METEORAGENT_DESKTOP_PLATFORM: desktopPlatform,
    METEORAGENT_DESKTOP_SESSIONS_DIR: storage.directory ?? "",
    METEORAGENT_DESKTOP_PREVIOUS_SESSIONS_DIRS: JSON.stringify(storage.previous),
    PI_WEB_DISABLE_SELF_UPDATE: "1",
    PI_WEB_DISABLE_RESTART: "1",
  };
}

async function startBackend(storage) {
  const password = randomBytes(32).toString("hex");
  logPath = join(app.getPath("userData"), "backend.log");
  log = createWriteStream(logPath, { flags: "a", mode: 0o600 });
  log.on("error", (error) => console.error(error.message));
  backend = fork(join(__dirname, "server.cjs"), ["start", "-H", host, "-p", String(port)], {
    cwd: packageDirectory,
    execPath: nodeExecutable,
    execArgv: [],
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: serverEnvironment(password, storage),
  });
  backend.stdout.pipe(log, { end: false });
  backend.stderr.pipe(log, { end: false });

  // Wait for this child to claim the port before sending its private password.
  await new Promise((resolve, reject) => {
    let stdout = "";
    const timeout = setTimeout(() => reject(new Error("本地服务启动超时。")), 30_000);
    const onOutput = (chunk) => {
      stdout = (stdout + chunk).slice(-2048);
      if (!/\bReady in\b/.test(stdout)) return;
      clearTimeout(timeout);
      backend.stdout.off("data", onOutput);
      resolve();
    };
    backend.stdout.on("data", onOutput);
    backend.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    backend.once("exit", (code) => {
      clearTimeout(timeout);
      if (quitting) return;
      const error = new Error(`本地服务已退出（${code ?? "已中断"}）。`);
      if (authenticated) reportStartupError(error);
      else reject(error);
    });
  });
  await authenticateBackend(password);
  authenticated = true;
}

function reportStartupError(error) {
  if (quitting) return;
  log?.write(`\n${error.message}\n`);
  dialog.showErrorBox(`${title} 启动失败`, `${error.message}\n\n日志：${logPath ?? app.getPath("userData")}`);
  app.quit();
}

function requireMainWindow(event) {
  const window = mainWindow;
  const frame = event.senderFrame;
  if (!window || window.isDestroyed() || event.sender !== window.webContents
    || !frame || frame !== window.webContents.mainFrame || !isLocal(frame.url)) {
    throw new Error("This action requires the main MeteorAgent window.");
  }
  return window;
}

function applyLoginItemSetting(enabled) {
  if (typeof app.setLoginItemSettings !== "function") return;
  try {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      openAsHidden: enabled,
      args: enabled ? ["--hidden"] : [],
    });
  } catch (error) {
    log?.write(`Login item setting failed: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

function launchedHiddenAtLogin() {
  if (process.argv.includes("--hidden")) return true;
  if (onMac && typeof app.getLoginItemSettings === "function") {
    try {
      return app.getLoginItemSettings().wasOpenedAsHidden === true;
    } catch {
      return false;
    }
  }
  return false;
}

async function checkForUpdatesFromMenu() {
  const currentVersion = app.getVersion();
  try {
    const response = await fetch(desktopManifestUrl, {
      cache: "no-store",
      redirect: "error",
      headers: {
        Accept: "application/json",
        "Cache-Control": "no-cache",
        Pragma: "no-cache",
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const manifest = await response.json();
    const installer = parseDesktopInstaller(manifest, desktopPlatform);
    if (!installer || !isNewerStableVersion(installer.version, currentVersion)) {
      await dialog.showMessageBox(mainWindow, {
        type: "info",
        message: "已是最新版本",
        detail: `当前运行 ${title} v${currentVersion}。`,
      });
      return;
    }
    const status = desktopUpdater.getProgress();
    if (status.phase === "downloading" || status.phase === "verifying" || status.phase === "preparing-restart") {
      await dialog.showMessageBox(mainWindow, {
        type: "info",
        message: `正在更新至 v${status.targetVersion ?? installer.version}`,
        detail: "更新正在后台下载或准备重启，请稍候。",
      });
      return;
    }
    const canAutoUpdate = Boolean(status.automaticUpdateSupported && installer.automatic);
    const buttons = canAutoUpdate ? ["立即更新并重启", "稍后"] : ["前往下载", "稍后"];
    const { response: choice } = await dialog.showMessageBox(mainWindow, {
      type: "info",
      message: `发现新版本 v${installer.version}`,
      detail: canAutoUpdate
        ? `当前版本 v${currentVersion}，点击“立即更新并重启”将自动下载校验并升级。`
        : `当前版本 v${currentVersion}，当前安装目录不支持应用内自动更新，请下载最新安装包覆盖安装。`,
      buttons,
      defaultId: 0,
      cancelId: buttons.length - 1,
    });
    if (choice === 0) {
      if (canAutoUpdate) desktopUpdater.start(installer.version);
      else openWebLink(installer.url);
    }
  } catch (error) {
    await dialog.showMessageBox(mainWindow, {
      type: "warning",
      message: "检查更新失败",
      detail: error instanceof Error ? error.message : String(error),
    });
  }
}

async function configurePortFromMenu() {
  const running = await runningUpdateSessions().catch(() => []);
  if (running.length > 0) {
    await dialog.showMessageBox(mainWindow, {
      type: "warning",
      message: "当前有任务正在运行",
      detail: "请先等待运行中的会话结束，再切换本地服务端口。",
    });
    return;
  }
  const nextAvailable = await findAvailablePort(host, port === DEFAULT_PORT ? DEFAULT_PORT + 1 : DEFAULT_PORT);
  const buttons = nextAvailable === DEFAULT_PORT
    ? [`恢复默认端口 (${DEFAULT_PORT}) 并重启`, "取消"]
    : [`切换到空闲端口 (${nextAvailable}) 并重启`, ...(port !== DEFAULT_PORT ? [`恢复默认端口 (${DEFAULT_PORT})`] : []), "取消"];
  const { response: choice } = await dialog.showMessageBox(mainWindow, {
    type: "question",
    message: `本地服务端口：${port}`,
    detail: `当前本地服务监听 http://${host}:${port}。切换端口将重启应用，本地会话与项目数据不会丢失。`,
    buttons,
    cancelId: buttons.length - 1,
  });
  let targetPort = null;
  if (choice === 0) targetPort = nextAvailable;
  else if (port !== DEFAULT_PORT && nextAvailable !== DEFAULT_PORT && choice === 1) targetPort = DEFAULT_PORT;
  if (!targetPort || targetPort === port) return;
  desktopSettings = writeDesktopSettings(app.getPath("userData"), { port: targetPort });
  app.relaunch();
  app.quit();
}

function buildApplicationMenu() {
  const about = onMac ? { role: "about" } : {
    label: `关于 ${title}`,
    click: () => { void dialog.showMessageBox({ message: title, detail: app.getVersion(), icon: nativeImage.createFromPath(desktopIcon) }); },
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: title,
      submenu: [
        about,
        { label: "检查更新…", click: () => { void checkForUpdatesFromMenu(); } },
        { type: "separator" },
        { label: `本地端口：${port}…`, click: () => { void configurePortFromMenu(); } },
        {
          label: "登录时启动",
          type: "checkbox",
          checked: desktopSettings.startAtLogin === true,
          click: (item) => {
            desktopSettings = writeDesktopSettings(app.getPath("userData"), { startAtLogin: item.checked });
            applyLoginItemSetting(desktopSettings.startAtLogin);
          },
        },
        { label: onMac ? "在访达中显示日志" : "在文件资源管理器中显示日志", click: () => shell.showItemInFolder(logPath) },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
  ]));
}

async function resolveStartupPort() {
  if (await isPortAvailable(host, port)) return;
  const fallback = await findAvailablePort(host, port + 1);
  const { response } = await dialog.showMessageBox({
    type: "warning",
    message: `端口 ${port} 已被占用`,
    detail: `MeteorAgent 本地服务无法监听端口 ${port}。是否改用空闲端口 ${fallback} 并记住该设置？`,
    buttons: [`改用端口 ${fallback}`, "退出"],
    defaultId: 0,
    cancelId: 1,
  });
  if (response !== 0) {
    app.quit();
    throw new Error(`端口 ${port} 已被占用。`);
  }
  desktopSettings = writeDesktopSettings(app.getPath("userData"), { port: fallback });
  setActivePort(fallback);
}

async function start() {
  if (onMac) {
    cachedLoginShellEnv = resolveMacLoginShellEnv();
  }
  desktopSettings = readDesktopSettings(app.getPath("userData"));
  setActivePort(desktopSettings.port);
  await resolveStartupPort();
  ipcMain.handle("magent:desktop-update-status", async (event) => {
    requireMainWindow(event);
    const runningSessionIds = await runningUpdateSessions().catch(() => []);
    return { ...desktopUpdater.getProgress(), runningSessionIds };
  });
  ipcMain.handle("magent:desktop-update-start", (event, version) => {
    requireMainWindow(event);
    return { ...desktopUpdater.start(version), runningSessionIds: [] };
  });
  ipcMain.on("magent:has-clipboard-files", (event) => {
    try {
      requireMainWindow(event);
      event.returnValue = hasClipboardFiles(clipboard);
    } catch {
      event.returnValue = false;
    }
  });
  ipcMain.handle("magent:read-clipboard-files", async (event) => {
    requireMainWindow(event);
    return readClipboardFiles(clipboard);
  });
  ipcMain.handle("magent:select-directory", async (event) => {
    const window = requireMainWindow(event);
    const selected = await dialog.showOpenDialog(window, { properties: ["openDirectory"] });
    return selected.canceled ? null : selected.filePaths[0] ?? null;
  });
  ipcMain.handle("magent:session-storage", (event) => {
    requireMainWindow(event);
    return sessionStorage.get();
  });
  ipcMain.handle("magent:choose-session-storage", async (event) => {
    const window = requireMainWindow(event);
    if (sessionStorageChanging) return null;
    sessionStorageChanging = true;
    try {
      const selected = await dialog.showOpenDialog(window, { properties: ["openDirectory", "createDirectory"] });
      return selected.canceled || !selected.filePaths[0] ? null : await sessionStorage.choose(selected.filePaths[0]);
    } finally {
      sessionStorageChanging = false;
    }
  });
  ipcMain.handle("magent:cancel-session-storage", async (event) => {
    requireMainWindow(event);
    if (sessionStorageChanging) return null;
    sessionStorageChanging = true;
    try {
      return await sessionStorage.cancel();
    } finally {
      sessionStorageChanging = false;
    }
  });
  // HTTP cookies are scoped to a host, so keep this profile's loopback requests
  // on the desktop service's port.
  const loopbackRequests = { urls: [`http://${host}/*`, `https://${host}/*`] };
  const { webRequest } = session.defaultSession;
  webRequest.onBeforeRequest(loopbackRequests, (details, done) => {
    if (!isLocal(details.url)) return done({ cancel: true });
    if (details.method !== "GET" && details.method !== "HEAD" && new URL(details.url).pathname.startsWith("/api/")) {
      if (updateHandoff) return done({ cancel: true });
      pendingWrites.add(details.id);
    }
    done({ cancel: false });
  });
  webRequest.onCompleted(loopbackRequests, ({ id }) => pendingWrites.delete(id));
  webRequest.onErrorOccurred(loopbackRequests, ({ id }) => pendingWrites.delete(id));
  const permissions = new Set(["clipboard-sanitized-write", "notifications"]);
  session.defaultSession.setPermissionCheckHandler((_, permission, requestingOrigin) => (
    isLocal(requestingOrigin) && permissions.has(permission)
  ));
  session.defaultSession.setPermissionRequestHandler((_, permission, allow, details) => (
    allow(isLocal(details.requestingUrl) && permissions.has(permission))
  ));
  if (onMac) app.setAboutPanelOptions({ applicationName: title, applicationVersion: app.getVersion() });
  buildApplicationMenu();
  desktopUpdater.restoreResult(await readDesktopUpdateResult(app.getPath("userData")).catch(() => null));
  await startBackend(await sessionStorage.prepare());
  if (!launchedHiddenAtLogin()) {
    await showWindow();
  }
  await signalDesktopUpdateReady({ userData: app.getPath("userData"), version: app.getVersion() });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("before-quit", () => {
    quitting = true;
    if (backend?.connected) backend.disconnect();
  });
  app.on("window-all-closed", () => { if (!onMac) app.quit(); });
  app.on("activate", () => { void showWindow().catch(reportStartupError); });
  app.on("second-instance", () => { void showWindow().catch(reportStartupError); });
  void app.whenReady().then(start).catch(reportStartupError);
}
