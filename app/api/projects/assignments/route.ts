import { desktopProjectLifecycleEnabled, getProjectSnapshot, ProjectStoreError, setSessionProjects } from "@/lib/project-store";
import { getRpcSession } from "@/lib/rpc-manager";
import { listAllSessions, readSessionHeader, resolveSessionPath } from "@/lib/session-reader";
import { projectErrorResponse, projectSnapshotResponse } from "../responses";
import { projectSessionChangeGuard } from "../session-runtime";

export async function POST(req: Request): Promise<Response> {
  try {
    const body = await req.json().catch(() => null) as { sessionIds?: unknown; projectId?: unknown } | null;
    if (!body || !Array.isArray(body.sessionIds) || body.sessionIds.length === 0
      || !body.sessionIds.every((id): id is string => typeof id === "string" && id.length > 0)
      || (body.projectId !== null && typeof body.projectId !== "string")) {
      throw new ProjectStoreError("Choose a project and at least one chat");
    }
    const sessionIds = new Set<string>(body.sessionIds);
    const desktop = desktopProjectLifecycleEnabled();
    if (desktop) {
      const sessions = await listAllSessions({ force: true });
      const archived = getProjectSnapshot().archivedSessions ?? {};
      const byParent = new Map<string, string[]>();
      for (const session of sessions) {
        if (session.relation?.kind !== "side-question" || Object.hasOwn(archived, session.id)) continue;
        const parent = session.relation.parentSessionId;
        const children = byParent.get(parent) ?? [];
        children.push(session.id);
        byParent.set(parent, children);
      }
      for (const id of sessionIds) {
        for (const child of byParent.get(id) ?? []) sessionIds.add(child);
      }
    }
    const persisted = new Map<string, string>();
    for (const sessionId of sessionIds) {
      const session = getRpcSession(sessionId);
      if (session?.isAlive()) {
        if (desktop && session.sessionFile) persisted.set(sessionId, session.sessionFile);
        continue;
      }
      const path = await resolveSessionPath(sessionId);
      let exists = false;
      try {
        exists = path !== null && readSessionHeader(path)?.id === sessionId;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (!exists) throw new ProjectStoreError("Chat not found", 404);
      if (desktop && path) persisted.set(sessionId, path);
    }

    const guard = projectSessionChangeGuard("Wait for the chat to finish before moving it");
    const snapshot = await setSessionProjects(
      [...sessionIds],
      body.projectId,
      desktop ? {
        ...guard,
        beforeWrite: (changed) => {
          for (const id of changed) {
            if (getRpcSession(id)?.isAlive()) continue;
            const path = persisted.get(id);
            if (!path || readSessionHeader(path)?.id !== id) throw new ProjectStoreError("Chat not found", 404);
          }
          guard.beforeWrite(changed);
        },
      } : guard,
    );
    return projectSnapshotResponse(snapshot);
  } catch (error) {
    return projectErrorResponse(error);
  }
}
