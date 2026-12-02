import { lstatSync, realpathSync } from "node:fs";
import { isPathWithinRoots } from "./path-security";
import { ProjectStoreError, applyProjectLifecycle } from "./project-store";
import type { ProjectLifecycleAction, ProjectLifecycleResult } from "./projects";
import { getRpcSession, getRpcSessionInfos, hasBusyRpcSessionForProjectChange } from "./rpc-manager";
import { deleteSessionWithGoal } from "./session-goal";
import {
  invalidateSessionListCache,
  invalidateSessionPathCache,
  listAllSessions,
  mergeSessionLists,
  readSessionHeader,
} from "./session-reader";
import { getSessionStorageRoot } from "./session-storage";
import type { SessionInfo } from "./types";

function checkedSessionPath(session: SessionInfo | undefined): string | undefined {
  if (!session) return;
  const path = session.path;
  if (!path || !path.endsWith(".jsonl")) throw new ProjectStoreError("Invalid saved chat path", 409);
  try {
    if (!lstatSync(path).isFile()) throw new ProjectStoreError("Invalid saved chat file", 409);
    const real = realpathSync.native(path);
    const sessionsDir = realpathSync.native(getSessionStorageRoot());
    if (!isPathWithinRoots(real, new Set([sessionsDir])) || readSessionHeader(real)?.id !== session.id) {
      throw new ProjectStoreError("Saved chat no longer matches its record", 409);
    }
    return real;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function changeDesktopProjectLifecycle(action: ProjectLifecycleAction, id: string): Promise<ProjectLifecycleResult> {
  const deleting = action === "delete-session" || action === "delete-project";
  const scoped = new Set<string>();
  const changes = globalThis.__magentChangingProjectSessions ??= new Set();
  const byId = new Map<string, SessionInfo>();
  const checkedPaths = new Map<string, string>();
  try {
    return await applyProjectLifecycle(action, id, {
      sessions: async () => {
        const sessions = mergeSessionLists(await listAllSessions({ force: true }), getRpcSessionInfos({ includeTransient: true }));
        for (const session of sessions) byId.set(session.id, session);
        return sessions;
      },
      beforeWrite: (ids) => {
        for (const sessionId of ids) {
          if (changes.has(sessionId) || hasBusyRpcSessionForProjectChange(sessionId)) {
            throw new ProjectStoreError("Wait for the chat to finish before changing its archive status", 409);
          }
          if (deleting) {
            const path = checkedSessionPath(byId.get(sessionId));
            if (path) checkedPaths.set(sessionId, path);
          }
        }
        for (const sessionId of ids) {
          changes.add(sessionId);
          scoped.add(sessionId);
          getRpcSession(sessionId)?.destroy();
        }
      },
      ...(deleting ? { deleteSession: async (sessionId: string) => {
        const path = checkedSessionPath(byId.get(sessionId));
        if (path && path !== checkedPaths.get(sessionId)) {
          throw new ProjectStoreError("Saved chat changed during deletion", 409);
        }
        if (path) await deleteSessionWithGoal(path);
        invalidateSessionPathCache(sessionId);
        invalidateSessionListCache();
      } } : {}),
    });
  } finally {
    for (const sessionId of scoped) changes.delete(sessionId);
  }
}
