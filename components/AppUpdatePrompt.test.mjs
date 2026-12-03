import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = await readFile(new URL("./AppUpdatePrompt.tsx", import.meta.url), "utf8");

test("the global update prompt uses the automatic install endpoint and health-based reload", () => {
  assert.match(source, /\/api\/app-update\/install/);
  assert.match(source, /\/api\/relay-health/);
  assert.match(source, /window\.location\.reload\(\)/);
  assert.match(source, /current\?\.phase === "preparing-restart" && next\.phase === "idle"/);
});

test("the update prompt checks again while a long-running app remains open", () => {
  assert.match(source, /setInterval\(checkForUpdate, UPDATE_CHECK_INTERVAL_MS\)/);
  assert.match(source, /visibilitychange/);
});

test("a manual update check opens the prompt even when the release was snoozed", () => {
  assert.match(source, /MANUAL_APP_UPDATE_RESULT_EVENT/);
  assert.match(source, /localStorage\.removeItem\(SNOOZE_KEY\)/);
  assert.match(source, /setUpdate\(result\)/);
  assert.match(source, /setOpen\(true\)/);
});

test("a later up-to-date check clears a stale update prompt", () => {
  assert.match(source, /if \(!result\.updateAvailable\) \{/);
  assert.match(source, /setUpdate\(null\)/);
  assert.match(source, /setOpen\(false\)/);
  assert.match(source, /installingRef/);
});

test("the update prompt describes preserved data and blocks active-task updates", () => {
  assert.match(source, /appUpdate\.dataSafe/);
  assert.match(source, /runningCount > 0/);
  assert.match(source, /disabled=\{installing \|\| runningCount > 0\}/);
});

test("desktop updates use the native bridge only for supported target versions", () => {
  assert.match(source, /update\?\.desktop && update\.automaticUpdateSupported && hasNativeUpdater/);
  assert.match(source, /getDesktopUpdateStatus\?\.\(\)/);
  assert.match(source, /startDesktopUpdate\?\.\(update\.latestVersion\)/);
  assert.match(source, /if \(nativeUpdate \|\| status\?\.phase !== "preparing-restart"/);
  assert.match(source, /appUpdate\.updateAndRestart/);
  assert.match(source, /appUpdate\.desktopDownload/);
});

test("the desktop preload forwards only the target version when requesting an update", async () => {
  const preload = await readFile(new URL("../desktop/preload.cjs", import.meta.url), "utf8");
  const calls = [];
  let bridge;
  runInNewContext(preload, {
    require: () => ({
      contextBridge: {
        exposeInMainWorld(name, api) {
          assert.equal(name, "piDesktop");
          bridge = api;
        },
      },
      ipcRenderer: {
        invoke: (...args) => {
          calls.push(args);
          return Promise.resolve({});
        },
      },
    }),
  });
  await bridge.getDesktopUpdateStatus();
  await bridge.startDesktopUpdate("0.1.33");
  assert.deepEqual(calls, [
    ["magent:desktop-update-status"],
    ["magent:desktop-update-start", "0.1.33"],
  ]);
});
