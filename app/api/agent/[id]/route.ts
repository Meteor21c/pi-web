import { NextResponse } from "next/server";
import { resolveSessionPath } from "@/lib/session-reader";
import { startRpcSession, getRpcSession, setRpcSessionTools } from "@/lib/rpc-manager";
import { rebrandMeteorAgentState } from "@/lib/meteoragent-brand";
import { isWorkMode } from "@/lib/prompt-presets";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { desktopProjectSessionBlocked } from "@/lib/project-store";

// POST /api/agent/[id] - Send a command to an existing session
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  let commandType: string | undefined;
  let promptAccepted = false;

  try {
    const body = await req.json() as { type: string; [key: string]: unknown };
    commandType = typeof body.type === "string" ? body.type : undefined;
    const archived = () => NextResponse.json({ error: "Restore this chat before continuing it", accepted: false, code: "prompt_rejected" }, { status: 409 });
    if (desktopProjectSessionBlocked(id)) return archived();
    if (commandType === "set_work_mode" || commandType === "reload" || commandType === "extension_ui_response" || commandType === "extension_ui_input"
      || commandType === "extension_ui_card_message" || commandType === "extension_ui_card_fallback"
      || commandType === "set_side_question_parent_approval" || commandType === "fork_side_question" || commandType === "adopt_side_question"
      || body.computerUseApprovalPolicy !== undefined) {
      if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
      if (!hasJsonContentType(req)) return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
      if (commandType === "set_work_mode" && !isWorkMode(body.mode)) return NextResponse.json({ error: "Invalid work mode" }, { status: 400 });
    }
    const requestedToolNames = body.toolNames;
    if (
      requestedToolNames !== undefined
      && (!Array.isArray(requestedToolNames) || requestedToolNames.some((name) => typeof name !== "string"))
    ) {
      throw new Error("toolNames must be an array of strings");
    }
    const toolNames = requestedToolNames as string[] | undefined;

    // Fast path: already-running session
    const existing = getRpcSession(id);
    if (body.type === "set_tools") {
      const filePath = existing?.sessionFile || await resolveSessionPath(id) || undefined;
      if (desktopProjectSessionBlocked(id)) return archived();
      if (!existing?.isAlive() && !filePath) {
        return NextResponse.json({ error: "Session not found" }, { status: 404 });
      }
      const changed = await setRpcSessionTools(id, filePath, toolNames);
      return NextResponse.json({
        success: true,
        data: { sessionId: changed.sessionId, recreated: changed.recreated },
      });
    }
    if (existing?.isAlive()) {
      const result = await existing.send(body);
      promptAccepted = body.type === "prompt";
      return NextResponse.json({
        success: true,
        data: body.type === "get_state" ? rebrandMeteorAgentState(result) : result,
      });
    }

    const filePath = await resolveSessionPath(id);
    if (desktopProjectSessionBlocked(id)) return archived();
    if (!filePath) {
      return NextResponse.json({
        error: "Session not found",
        ...(body.type === "prompt"
          ? { code: "prompt_rejected", accepted: false }
          : {}),
      }, { status: 404 });
    }

    const { session } = await startRpcSession(id, filePath, undefined, {
      ...(toolNames !== undefined ? { toolNames } : {}),
    });
    const result = await session.send(body);
    promptAccepted = body.type === "prompt";

    return NextResponse.json({
      success: true,
      data: body.type === "get_state" ? rebrandMeteorAgentState(result) : result,
    });
  } catch (error) {
    return NextResponse.json({
      error: error instanceof Error ? error.message : String(error),
      ...(commandType === "prompt" && !promptAccepted
        ? { code: "prompt_rejected", accepted: false }
        : {}),
    }, { status: 500 });
  }
}

// GET /api/agent/[id] - Get current agent state
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    const session = getRpcSession(id);
    if (!session || !session.isAlive()) {
      return NextResponse.json({ running: false });
    }

    const state = rebrandMeteorAgentState(await session.send({ type: "get_state" }));
    const slim = new URL(req.url).searchParams.has("slim");
    if (slim && state && typeof state === "object" && !Array.isArray(state) && "systemPrompt" in state) {
      const rest = { ...(state as Record<string, unknown>) };
      delete rest.systemPrompt;
      return NextResponse.json({ running: true, state: rest });
    }
    return NextResponse.json({ running: true, state });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
