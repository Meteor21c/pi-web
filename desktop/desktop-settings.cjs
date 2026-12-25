"use strict";

/* eslint-disable @typescript-eslint/no-require-imports -- Bundled with the CommonJS desktop entry point. */
const { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } = require("node:fs");
const net = require("node:net");
const { dirname, join } = require("node:path");

const DEFAULT_PORT = 30341;
const MIN_PORT = 1024;
const MAX_PORT = 65535;
const SETTINGS_FILENAME = "desktop-settings.json";

function normalizePort(value) {
  const num = typeof value === "string" && value.trim() !== "" ? Number(value.trim()) : value;
  if (typeof num !== "number" || !Number.isInteger(num)) return null;
  if (num < MIN_PORT || num > MAX_PORT) return null;
  return num;
}

function settingsPath(userData) {
  return join(userData, SETTINGS_FILENAME);
}

function readDesktopSettings(userData) {
  const defaults = { port: DEFAULT_PORT, startAtLogin: false };
  if (!userData || typeof userData !== "string") return defaults;
  const file = settingsPath(userData);
  if (!existsSync(file)) return defaults;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return defaults;
    const port = normalizePort(parsed.port) ?? DEFAULT_PORT;
    const startAtLogin = parsed.startAtLogin === true;
    return { port, startAtLogin };
  } catch {
    return defaults;
  }
}

function writeDesktopSettings(userData, partial) {
  const current = readDesktopSettings(userData);
  const next = {
    port: partial.port !== undefined ? (normalizePort(partial.port) ?? current.port) : current.port,
    startAtLogin: typeof partial.startAtLogin === "boolean" ? partial.startAtLogin : current.startAtLogin,
  };
  const file = settingsPath(userData);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
  return next;
}

function isPortAvailable(host, port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.once("listening", () => {
      server.close(() => resolve(true));
    });
    server.listen({ host, port, exclusive: true });
  });
}

async function findAvailablePort(host, preferredPort = DEFAULT_PORT, maxOffsets = 50) {
  const start = normalizePort(preferredPort) ?? DEFAULT_PORT;
  for (let offset = 0; offset <= maxOffsets; offset += 1) {
    const candidate = start + offset;
    if (candidate > MAX_PORT) break;
    if (await isPortAvailable(host, candidate)) return candidate;
  }
  // Fallback to an OS-assigned ephemeral loopback port.
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.once("listening", () => {
      const address = server.address();
      const assigned = typeof address === "object" && address ? address.port : DEFAULT_PORT;
      server.close(() => resolve(assigned));
    });
    server.listen({ host, port: 0, exclusive: true });
  });
}

module.exports = {
  DEFAULT_PORT,
  MIN_PORT,
  MAX_PORT,
  normalizePort,
  readDesktopSettings,
  writeDesktopSettings,
  isPortAvailable,
  findAvailablePort,
};
