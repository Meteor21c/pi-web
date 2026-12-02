import { existsSync } from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { NextResponse } from "next/server";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { getRpcSession } from "@/lib/rpc-manager";
import { invalidateSessionListCache, resolveSessionPath } from "@/lib/session-reader";
import { parseSessionGoalUpdate, readSessionGoal, SessionGoalError, updateSessionGoal } from "@/lib/session-goal";
import { desktopProjectLifecycleEnabled, desktopProjectSessionBlocked } from "@/lib/project-store";
import { readSideQuestionMeta } from "@/lib/session-side-question";

interface RouteContext {
  params: Promise<{ id: string }>;
}

async function locateSession(id: string) {
  const rpc = getRpcSession(id);
  if (rpc?.isAlive() && rpc.sessionFile) {
    const path = rpc.sessionFile;
    return {
      path,
      persist: existsSync(path) ? undefined : () => {
        if (getRpcSession(id) !== rpc || !rpc.isAlive() || rpc.sessionFile !== path) return;
        rpc.persistUnflushedSession();
        invalidateSessionListCache();
      },
    };
  }
  const path = await resolveSessionPath(id);
  return path && existsSync(path) ? { path } : null;
}

function json(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

export async function GET(_req: Request, { params }: RouteContext) {
  const { id } = await params;
  try {
    const session = await locateSession(id);
    if (!session) return json({ error: "Session not found" }, 404);
    return json({ goal: readSessionGoal(session.path) });
  } catch {
    return json({ error: "Unable to read session goal" }, 500);
  }
}

export async function PUT(req: Request, { params }: RouteContext) {
  if (!isApiRequestAllowed(req)) return json({ error: "Untrusted API request" }, 403);
  if (!hasJsonContentType(req)) return json({ error: "Content-Type must be application/json" }, 415);
  const { id } = await params;
  try {
    const update = parseSessionGoalUpdate(await req.json().catch(() => null));
    const session = await locateSession(id);
    if (desktopProjectSessionBlocked(id)) return json({ error: "Restore this chat before editing it" }, 409);
    if (!session) return json({ error: "Session not found" }, 404);
    if (desktopProjectLifecycleEnabled() && readSideQuestionMeta((getRpcSession(id)?.inner.sessionManager
      ?? SessionManager.open(session.path)).getEntries() as never, id)) {
      return json({ error: "Side chats do not support Goal mode" }, 409);
    }
    const { goal, conflict } = await updateSessionGoal(session.path, update, session.persist);
    if (conflict) {
      return json({ error: "Session goal has changed", code: "goal_conflict", goal }, 409);
    }
    getRpcSession(id)?.onUserGoalChange?.(goal);
    return json({ goal });
  } catch (error) {
    if (error instanceof SessionGoalError) return json({ error: error.message }, error.status);
    return json({ error: "Unable to save session goal" }, 500);
  }
}
