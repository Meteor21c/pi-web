"use strict";

/* eslint-disable @typescript-eslint/no-require-imports -- Bundled with the CommonJS desktop entry point. */
const { execFileSync } = require("node:child_process");
const { delimiter } = require("node:path");

const START_MARKER = "__METEORAGENT_ENV_START__";
const END_MARKER = "__METEORAGENT_ENV_END__";
const DEFAULT_TIMEOUT_MS = 3000;

/**
 * Extracts key/value pairs from NUL-delimited `env -0` output wrapped in
 * sentinel markers so interactive shell banners or motd lines are ignored.
 */
function parseLoginShellEnvOutput(output, startMarker = START_MARKER, endMarker = END_MARKER) {
  if (typeof output !== "string" || !output) return null;
  const start = output.indexOf(startMarker);
  if (start < 0) return null;
  const end = output.indexOf(endMarker, start + startMarker.length);
  if (end < 0) return null;

  const payload = output.slice(start + startMarker.length, end);
  const env = {};
  for (const entry of payload.split("\0")) {
    if (!entry) continue;
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const key = entry.slice(0, eq);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    env[key] = entry.slice(eq + 1);
  }
  return Object.keys(env).length > 0 ? env : null;
}

function dedupePath(parts, sep = delimiter) {
  const seen = new Set();
  const ordered = [];
  for (const raw of parts) {
    if (typeof raw !== "string" || !raw) continue;
    for (const item of raw.split(sep)) {
      if (!item || seen.has(item)) continue;
      seen.add(item);
      ordered.push(item);
    }
  }
  return ordered.join(sep);
}

/**
 * Merges a resolved login shell environment into the desktop process
 * environment while keeping bundled node ahead on PATH and preserving
 * explicit desktop/operator variables.
 */
function mergeLoginShellEnv(baseEnv, shellEnv, options = {}) {
  const onWindows = options.onWindows ?? process.platform === "win32";
  const onMac = options.onMac ?? process.platform === "darwin";
  const pathKey = onWindows ? "Path" : "PATH";
  const sep = options.delimiter ?? delimiter;
  const nodeDirectory = options.nodeDirectory ?? "";

  const merged = {
    ...(shellEnv && typeof shellEnv === "object" ? shellEnv : {}),
    ...baseEnv,
  };

  const basePath = onWindows
    ? Object.entries(baseEnv).find(([key]) => key.toLowerCase() === "path")?.[1]
    : baseEnv.PATH;
  const shellPath = shellEnv && typeof shellEnv === "object" ? shellEnv.PATH : undefined;

  if (onWindows) {
    for (const key of Object.keys(merged)) {
      if (key !== pathKey && key.toLowerCase() === "path") delete merged[key];
    }
  }

  const systemToolDirectories = onMac ? ["/opt/homebrew/bin", "/usr/local/bin"] : [];
  // Order: bundled node -> user login shell PATH (nvm/conda/cargo/brew) -> fallback system dirs -> inherited PATH
  merged[pathKey] = dedupePath(
    [nodeDirectory, shellPath, ...systemToolDirectories, basePath],
    sep,
  );
  return merged;
}

/**
 * On macOS GUI launches, Electron inherits a minimal `/usr/bin:/bin` PATH.
 * Query the user's login shell once with a tight timeout so dev toolchains
 * (nvm, pyenv, conda, cargo, homebrew) work inside MeteorAgent terminals and tools.
 */
function resolveMacLoginShellEnv(options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") return null;
  const shell = options.shell || process.env.SHELL || "/bin/zsh";
  const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const runner = options.execFileSync ?? execFileSync;

  try {
    const command = `printf '${START_MARKER}'; /usr/bin/env -0; printf '${END_MARKER}'`;
    const output = runner(shell, ["-ilc", command], {
      encoding: "utf8",
      timeout,
      maxBuffer: 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parseLoginShellEnvOutput(output);
  } catch {
    return null;
  }
}

module.exports = {
  START_MARKER,
  END_MARKER,
  parseLoginShellEnvOutput,
  mergeLoginShellEnv,
  resolveMacLoginShellEnv,
};
