import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const {
  DEFAULT_PORT,
  findAvailablePort,
  isPortAvailable,
  normalizePort,
  readDesktopSettings,
  writeDesktopSettings,
} = require("../desktop/desktop-settings.cjs");

test("normalizePort validates bounds and rejects non-integers", () => {
  assert.equal(normalizePort(30341), 30341);
  assert.equal(normalizePort("8080"), 8080);
  assert.equal(normalizePort(1023), null);
  assert.equal(normalizePort(65536), null);
  assert.equal(normalizePort(3.14), null);
  assert.equal(normalizePort("abc"), null);
});

test("readDesktopSettings and writeDesktopSettings persist atomically and recover from corrupt files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "desktop-settings-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(readDesktopSettings(dir), { port: DEFAULT_PORT, startAtLogin: false });

  const saved = writeDesktopSettings(dir, { port: 31234, startAtLogin: true });
  assert.deepEqual(saved, { port: 31234, startAtLogin: true });
  assert.deepEqual(readDesktopSettings(dir), { port: 31234, startAtLogin: true });

  // Partial updates keep untouched fields
  writeDesktopSettings(dir, { startAtLogin: false });
  assert.deepEqual(readDesktopSettings(dir), { port: 31234, startAtLogin: false });

  // Corrupt JSON falls back safely to defaults
  writeFileSync(join(dir, "desktop-settings.json"), "{not-valid-json", "utf8");
  assert.deepEqual(readDesktopSettings(dir), { port: DEFAULT_PORT, startAtLogin: false });
});

test("isPortAvailable and findAvailablePort step past an occupied loopback port", async (t) => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen({ host: "127.0.0.1", port: 0 }, resolve));
  t.after(() => new Promise((resolve) => blocker.close(resolve)));

  const occupiedPort = blocker.address().port;
  assert.equal(await isPortAvailable("127.0.0.1", occupiedPort), false);

  const freePort = await findAvailablePort("127.0.0.1", occupiedPort, 20);
  assert.notEqual(freePort, occupiedPort);
  assert.equal(await isPortAvailable("127.0.0.1", freePort), true);
});
