"use strict";

/* eslint-disable @typescript-eslint/no-require-imports -- Electron loads sandboxed preloads as CommonJS. */
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("piDesktop", {
  selectDirectory: () => ipcRenderer.invoke("magent:select-directory"),
  getSessionStorage: () => ipcRenderer.invoke("magent:session-storage"),
  chooseSessionStorage: () => ipcRenderer.invoke("magent:choose-session-storage"),
  cancelSessionStorage: () => ipcRenderer.invoke("magent:cancel-session-storage"),
  getDesktopUpdateStatus: () => ipcRenderer.invoke("magent:desktop-update-status"),
  startDesktopUpdate: (version) => ipcRenderer.invoke("magent:desktop-update-start", version),
  hasClipboardFiles: () => ipcRenderer.sendSync("magent:has-clipboard-files") === true,
  readClipboardFiles: () => ipcRenderer.invoke("magent:read-clipboard-files"),
});
