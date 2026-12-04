import { getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

function getDesktopSessionStorageRoot(): string | undefined {
  const platform = process.env.METEORAGENT_DESKTOP_PLATFORM;
  const root = process.env.METEORAGENT_DESKTOP_SESSIONS_DIR;
  return (platform === "macos-arm64" || platform === "windows-x64") && root && isAbsolute(root)
    ? resolve(root)
    : undefined;
}

export function getSessionStorageRoot(): string {
  return getDesktopSessionStorageRoot() ?? join(getAgentDir(), "sessions");
}

/** Matches Pi's per-working-directory layout inside the user's selected store. */
export function createSessionStorageDirectory(cwd: string): string | undefined {
  const root = getDesktopSessionStorageRoot();
  if (!root) return undefined;
  if (!existsSync(root)) throw new Error("The selected chat history folder is unavailable");
  const encoded = resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-");
  return join(root, `--${encoded}--`);
}

/** Reopened chats keep new branches beside their history, including after a move. */
export function openStoredSession(filePath: string): SessionManager {
  const path = resolve(filePath);
  return SessionManager.open(path, dirname(path));
}

/** Old JSONL headers keep their original branch paths after a storage move. */
export function remapSessionStoragePath(path: string): string {
  const root = getDesktopSessionStorageRoot();
  const previous = process.env.METEORAGENT_DESKTOP_PREVIOUS_SESSIONS_DIRS;
  if (!root || !previous) return path;
  let directories: unknown;
  try {
    directories = JSON.parse(previous);
  } catch {
    return path;
  }
  if (!Array.isArray(directories)) return path;
  for (const directory of directories) {
    if (typeof directory !== "string" || !isAbsolute(directory)) continue;
    const entry = relative(directory, path);
    if (entry && entry !== ".." && !entry.startsWith(`..${sep}`) && !isAbsolute(entry)) {
      return join(root, entry);
    }
  }
  return path;
}
