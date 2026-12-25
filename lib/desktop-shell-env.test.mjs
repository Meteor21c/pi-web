import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const {
  END_MARKER,
  START_MARKER,
  mergeLoginShellEnv,
  parseLoginShellEnvOutput,
  resolveMacLoginShellEnv,
} = require("../desktop/shell-env.cjs");

test("parseLoginShellEnvOutput ignores shell banners and parses NUL-delimited variables", () => {
  const raw = [
    "Last login: Fri Dec 25 16:00:00 on ttys001\nWelcome!\n",
    START_MARKER,
    "PATH=/Users/me/.nvm/versions/node/v22/bin:/opt/homebrew/bin:/usr/bin\0",
    "MULTI_LINE=line1\nline2\0",
    "INVALID KEY=ignored\0",
    "CARGO_HOME=/Users/me/.cargo\0",
    END_MARKER,
    "\nbye\n",
  ].join("");

  const parsed = parseLoginShellEnvOutput(raw);
  assert.deepEqual(parsed, {
    PATH: "/Users/me/.nvm/versions/node/v22/bin:/opt/homebrew/bin:/usr/bin",
    MULTI_LINE: "line1\nline2",
    CARGO_HOME: "/Users/me/.cargo",
  });

  assert.equal(parseLoginShellEnvOutput("no markers here"), null);
});

test("mergeLoginShellEnv puts bundled node first, keeps login shell toolchains, and deduplicates PATH", () => {
  const merged = mergeLoginShellEnv(
    { PATH: "/usr/bin:/bin", CUSTOM_BASE: "base-wins" },
    { PATH: "/Users/me/.nvm/bin:/opt/homebrew/bin:/usr/bin", CUSTOM_BASE: "shell-loses", CONDA_PREFIX: "/opt/conda" },
    { onMac: true, onWindows: false, nodeDirectory: "/app/runtime/node/bin", delimiter: ":" },
  );

  assert.equal(merged.CUSTOM_BASE, "base-wins");
  assert.equal(merged.CONDA_PREFIX, "/opt/conda");
  assert.equal(
    merged.PATH,
    "/app/runtime/node/bin:/Users/me/.nvm/bin:/opt/homebrew/bin:/usr/bin:/usr/local/bin:/bin",
  );
});

test("resolveMacLoginShellEnv skips non-macOS and falls back cleanly on shell errors", () => {
  assert.equal(resolveMacLoginShellEnv({ platform: "win32" }), null);
  assert.equal(
    resolveMacLoginShellEnv({
      platform: "darwin",
      execFileSync: () => { throw new Error("timed out"); },
    }),
    null,
  );
  const resolved = resolveMacLoginShellEnv({
    platform: "darwin",
    execFileSync: () => `${START_MARKER}HOME=/Users/me\0PATH=/opt/homebrew/bin:/usr/bin\0${END_MARKER}`,
  });
  assert.deepEqual(resolved, { HOME: "/Users/me", PATH: "/opt/homebrew/bin:/usr/bin" });
});
