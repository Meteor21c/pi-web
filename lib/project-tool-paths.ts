import { lstatSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isExistingPathWithinRoots } from "./path-security";
import { toNativePath } from "./paths";

const FILE_TOOLS = new Set(["read", "write", "edit", "find", "grep", "ls"]);
const TEMP_ARTIFACT_SINGLE_KEYS = [
  "outputPath",
  "outputDir",
  "screenshotDir",
  "imagePath",
  "filePath",
] as const;
const TEMP_ARTIFACT_ARRAY_KEYS = [
  "screenshotPathsPreview",
  "screenshotPaths",
  "imagePaths",
  "outputFiles",
] as const;

export interface ProjectToolPathOptions {
  /** Extra files or directories allowed strictly for read-only `read` tool calls. */
  readOnlyRoots?: readonly string[];
}

export function isProjectFileTool(name: string): boolean {
  return FILE_TOOLS.has(name);
}

/**
 * Collect read-only paths for skills already loaded into the active session.
 * Directory-based skills (`.../SKILL.md`) allow reading companion reference
 * files inside their own `baseDir`; single-file skills only allow `filePath`.
 */
export function collectSkillReadRoots(
  skills: ReadonlyArray<{ filePath?: string; baseDir?: string }>,
): string[] {
  const roots = new Set<string>();
  for (const skill of skills) {
    const filePath = typeof skill.filePath === "string" ? skill.filePath.trim() : "";
    if (!filePath || filePath.includes("\0")) continue;
    roots.add(filePath);
    const baseDir = typeof skill.baseDir === "string" ? skill.baseDir.trim() : "";
    if (baseDir && !baseDir.includes("\0") && basename(filePath).toLowerCase() === "skill.md") {
      roots.add(baseDir);
    }
  }
  return [...roots];
}

/**
 * Collect verified read-only artifact paths returned by tools (for example
 * `document_parse` writing parsed text/screenshots to a temp directory).
 * Every candidate must already exist strictly inside `tempRoot` after realpath
 * resolution so a tool result can never grant read access to arbitrary host paths.
 */
export function collectTempToolArtifactReadRoots(
  details: unknown,
  tempRoot: string = tmpdir(),
): string[] {
  if (!details || typeof details !== "object" || Array.isArray(details)) return [];
  const record = details as Record<string, unknown>;
  const candidates: string[] = [];
  for (const key of TEMP_ARTIFACT_SINGLE_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim() && !value.includes("\0")) {
      candidates.push(value.trim());
    }
  }
  for (const key of TEMP_ARTIFACT_ARRAY_KEYS) {
    const value = record[key];
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      if (typeof item === "string" && item.trim() && !item.includes("\0")) {
        candidates.push(item.trim());
      }
    }
  }
  if (candidates.length === 0) return [];
  const tempRoots = new Set([tempRoot]);
  const verified = new Set<string>();
  for (const candidate of candidates) {
    const nativeCandidate = toNativePath(candidate);
    if (isExistingPathWithinRoots(nativeCandidate, tempRoots)) {
      verified.add(nativeCandidate);
    }
  }
  return [...verified];
}

export function allowsProjectToolPath(
  name: string,
  args: unknown,
  cwd: string,
  directories: readonly string[],
  options?: ProjectToolPathOptions,
): boolean {
  const input = args as { path?: unknown } | null;
  const inputPath = input?.path ?? ".";
  if (typeof inputPath !== "string" || inputPath.includes("\0")) return false;
  // Match the Pi built-in tools' path notation before checking the real path.
  let path = inputPath.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "");
  if (process.platform === "win32" && !path.includes("\\")) {
    const shellDrive = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(path);
    if (shellDrive) path = `${shellDrive[1]}:\\${shellDrive[2] ?? ""}`;
  }
  if (path === "~") path = homedir();
  else if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) {
    path = resolve(homedir(), path.slice(2));
  }
  try {
    if (path.startsWith("file://")) path = fileURLToPath(path);
  } catch {
    return false;
  }
  const roots = new Set(directories);
  const readOnlyRoots = name === "read" && options?.readOnlyRoots?.length
    ? new Set(options.readOnlyRoots)
    : undefined;
  let target = resolve(cwd, toNativePath(path || "."));
  // A new file inherits the path policy of its first existing ancestor.
  // lstat also detects a dangling symlink, which must not be treated as new.
  while (true) {
    try {
      lstatSync(target);
      if (isExistingPathWithinRoots(target, roots)) return true;
      return readOnlyRoots ? isExistingPathWithinRoots(target, readOnlyRoots) : false;
    } catch (error) {
      const parent = dirname(target);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || name !== "write" || parent === target) return false;
      target = parent;
    }
  }
}
