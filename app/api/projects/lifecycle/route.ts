import { changeDesktopProjectLifecycle } from "@/lib/project-session-lifecycle";
import { desktopProjectLifecycleEnabled, ProjectStoreError } from "@/lib/project-store";
import type { ProjectLifecycleAction } from "@/lib/projects";
import { hasJsonContentType, isLocalDesktopRequest } from "@/lib/request-security";
import { projectErrorResponse, projectResponse, projectSnapshotResponse } from "../responses";

const actions: ReadonlySet<string> = new Set<ProjectLifecycleAction>([
  "archive-project", "restore-project", "delete-project", "archive-session", "restore-session", "delete-session",
]);

export async function POST(request: Request): Promise<Response> {
  if (!desktopProjectLifecycleEnabled()) return projectResponse({ error: "Not found" }, 404);
  if (!isLocalDesktopRequest(request)) return projectResponse({ error: "Untrusted desktop request" }, 403);
  if (!hasJsonContentType(request)) return projectResponse({ error: "Content-Type must be application/json" }, 415);
  try {
    const body = await request.json().catch(() => null) as { action?: unknown; id?: unknown } | null;
    if (!body || typeof body.action !== "string" || !actions.has(body.action) || typeof body.id !== "string" || !body.id.trim()) {
      throw new ProjectStoreError("Choose a project or chat and an archive action");
    }
    return projectSnapshotResponse(await changeDesktopProjectLifecycle(body.action as ProjectLifecycleAction, body.id));
  } catch (error) {
    return projectErrorResponse(error);
  }
}
