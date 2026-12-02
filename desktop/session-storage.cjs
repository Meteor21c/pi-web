"use strict";

/* eslint-disable @typescript-eslint/no-require-imports -- Electron's main process uses CommonJS. */
const { randomUUID } = require("node:crypto");
const { constants } = require("node:fs");
const { cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, stat, writeFile } = require("node:fs/promises");
const { dirname, isAbsolute, join, relative, sep } = require("node:path");

class StorageError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function includesPath(root, path) {
  const entry = relative(root, path);
  return entry !== ".." && !entry.startsWith(`..${sep}`) && !isAbsolute(entry);
}

async function emptyDestination(path, excluded, projectDirectories) {
  const actual = await realpath(path);
  if (excluded.some((root) => includesPath(root, actual) || includesPath(actual, root))) {
    throw new StorageError("inside-app");
  }
  if (projectDirectories.some((root) => includesPath(root, actual))) throw new StorageError("inside-project");
  const info = await stat(actual, { bigint: true });
  if (!info.isDirectory() || (await readdir(actual)).length !== 0) throw new StorageError("not-empty");
  return { path: actual, identity: `${info.dev}:${info.ino}` };
}

/** The restart stages a private copy before committing the active location. */
function createSessionStorage(profile, defaultDirectory, applicationDirectory) {
  const configuration = join(profile, "session-storage.json");
  const activeDirectory = (state) => state.directory ?? defaultDirectory;

  async function read() {
    let value;
    try {
      value = JSON.parse(await readFile(configuration, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return { version: 1 };
      throw error;
    }
    if (value?.version !== 1 || (value.directory !== undefined && !isAbsolute(value.directory))) {
      throw new Error("会话记录位置配置无法读取。");
    }
    return value;
  }

  async function write(state) {
    await mkdir(profile, { recursive: true, mode: 0o700 });
    const temporary = join(profile, `session-storage.${randomUUID()}.tmp`);
    await writeFile(temporary, JSON.stringify(state), { flag: "wx", mode: 0o600 });
    await rename(temporary, configuration);
  }

  function describe(state) {
    return {
      directory: activeDirectory(state),
      pending: state.pending ? join(state.pending.path, "sessions") : null,
      issue: state.issue ?? null,
    };
  }

  async function destination(path, source, previous = []) {
    const excluded = await Promise.all([source, profile, applicationDirectory, ...previous].map((root) => realpath(root).catch(() => root)));
    // The default agent folder still owns project metadata after a move.
    const projectData = await readFile(join(dirname(defaultDirectory), "meteoragent-projects.json"), "utf8")
      .then((content) => JSON.parse(content)).catch(() => null);
    const projectPaths = Array.isArray(projectData?.projects)
      ? projectData.projects.flatMap((project) => Array.isArray(project?.directories) ? project.directories : [])
        .filter((entry) => typeof entry === "string" && isAbsolute(entry))
      : [];
    const projectDirectories = await Promise.all(projectPaths.map((root) => realpath(root).catch(() => root)));
    return emptyDestination(path, excluded, projectDirectories);
  }

  async function get() {
    return describe(await read());
  }

  async function choose(path) {
    const state = await read();
    try {
      const pending = await destination(path, activeDirectory(state), state.previous);
      const next = { ...state, pending, issue: null };
      await write(next);
      return describe(next);
    } catch (error) {
      return { ...describe(state), issue: error instanceof StorageError ? error.code : "unavailable" };
    }
  }

  async function cancel() {
    const next = { ...await read(), pending: undefined, issue: null };
    await write(next);
    return describe(next);
  }

  async function prepare() {
    let state = await read();
    if (state.directory) {
      try {
        const current = await lstat(state.directory);
        if (!current.isDirectory()) throw new StorageError("unavailable");
      } catch {
        throw new Error(`会话记录文件夹不可用。请重新连接磁盘后再启动。\n${state.directory}`);
      }
    }

    if (state.pending) {
      try {
        const source = activeDirectory(state);
        const selected = await destination(state.pending.path, source, state.previous);
        if (selected.identity !== state.pending.identity) throw new StorageError("unavailable");
        let sourceDirectory;
        try { sourceDirectory = await realpath(source); } catch (error) { if (state.directory || error.code !== "ENOENT") throw error; }

        // Copy into a new directory. A failed or interrupted copy cannot become
        // the active store, and an older installation can still use its files.
        const staging = await mkdtemp(join(selected.path, ".meteoragent-copy-"));
        if (sourceDirectory) {
          const entries = new Map();
          const fingerprint = (info) => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
          await cp(sourceDirectory, staging, {
            recursive: true, preserveTimestamps: true, mode: constants.COPYFILE_FICLONE,
            filter: async (path) => {
              const info = await lstat(path, { bigint: true });
              if (!info.isFile() && !info.isDirectory()) throw new StorageError("unsupported-entry");
              entries.set(path, info);
              return true;
            },
          });
          for (const [path, before] of entries) {
            const after = await lstat(path, { bigint: true });
            const copied = await lstat(join(staging, relative(sourceDirectory, path)), { bigint: true });
            if (fingerprint(before) !== fingerprint(after) || before.isFile() !== copied.isFile()
              || (before.isFile() && before.size !== copied.size)) throw new StorageError("copy-failed");
          }
        }
        const directory = join(selected.path, "sessions");
        await rename(staging, directory);
        const next = { version: 1, directory, previous: [...new Set([...(state.previous ?? []), source])] };
        await write(next);
        state = next;
      } catch (error) {
        state = { ...state, pending: undefined, issue: error instanceof StorageError ? error.code : "copy-failed" };
        await write(state);
      }
    }
    return { directory: state.directory, previous: state.previous ?? [] };
  }

  return { get, choose, cancel, prepare };
}

module.exports = { createSessionStorage };
