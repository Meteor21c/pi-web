import { normalizeFilePathSlashes } from "./file-paths";

export interface NamedProject {
  id: string;
  name: string;
  defaultDirectory: string;
  directories: string[];
  /** Response-only. Stored paths remain assigned while a drive is unavailable. */
  unavailableDirectories?: string[];
}

export interface ProjectSnapshot {
  projects: NamedProject[];
  /** A missing entry is a legacy chat. An explicit null denotes an independent chat. */
  assignments: Record<string, string | null>;
  archivedSessions?: Record<string, ArchivedProjectSession>;
  archivedProjects?: NamedProject[];
}

export interface ArchivedProjectSession {
  project: NamedProject | null;
  archivedAt: string;
  batchId: string;
  /** Sessions archived by archiving a project are restored with that project. */
  withProject?: true;
}

export type ProjectLifecycleAction = "archive-project" | "restore-project" | "delete-project"
  | "archive-session" | "restore-session" | "delete-session";

export interface ProjectLifecycleResult extends ProjectSnapshot {
  deletedSessionIds?: string[];
  restoredProjectId?: string;
}

/** Browser display check. The server validates actual paths and symbolic links. */
export function projectContainsDirectory(project: NamedProject, cwd: string): boolean {
  const windows = /^[a-z]:[\\/]|^\\\\|^\/\//i.test(cwd);
  const normalize = (path: string) => {
    const slashed = normalizeFilePathSlashes(path).replace(/\/+$/, "");
    return windows ? slashed.toLowerCase() : slashed;
  };
  const path = normalize(cwd);
  return project.directories.some((directory) => {
    if (project.unavailableDirectories?.includes(directory)) return false;
    const root = normalize(directory);
    return path === root || path.startsWith(root + "/");
  });
}

export function availableProjectDirectory(project: NamedProject): string | null {
  return [project.defaultDirectory, ...project.directories].find(
    (directory) => !project.unavailableDirectories?.includes(directory),
  ) ?? null;
}
