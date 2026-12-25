import { NextResponse } from "next/server";
import { existsSync } from "node:fs";
import { getWorkspaceConfigurationRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import {
  deleteMcpServer,
  listMcpConfiguration,
  parseMcpImportInput,
  patchMcpServer,
  saveCodemodeSettings,
  upsertMcpServer,
  type CodemodeUiSettings,
  type McpExposure,
  type McpScope,
} from "@/lib/mcp-config";
import { isMcpDisabledByOperator } from "@/lib/mcp-runtime";

export const dynamic = "force-dynamic";

async function resolveOptionalCwd(raw: unknown): Promise<string | null> {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const cwd = raw.trim();
  if (!existsSync(cwd)) throw new Error("Project directory does not exist");
  if (!isExistingFilePathAllowed(cwd, await getWorkspaceConfigurationRoots())) {
    throw new Error("Access denied");
  }
  return cwd;
}

function parseScope(value: unknown): McpScope {
  if (value !== "global" && value !== "project") throw new Error("scope must be global or project");
  return value;
}

export async function GET(req: Request) {
  try {
    const cwd = await resolveOptionalCwd(new URL(req.url).searchParams.get("cwd"));
    const config = listMcpConfiguration({ cwd });
    return NextResponse.json({
      ...config,
      disabledByOperator: isMcpDisabledByOperator(),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: message }, { status: message === "Access denied" ? 403 : 400 });
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json() as Record<string, unknown>;
    const cwd = await resolveOptionalCwd(body.cwd);
    const action = typeof body.action === "string" ? body.action : "add";

    if (action === "codemode") {
      const mode = body.mode;
      if (mode !== "auto" && mode !== "on" && mode !== "only" && mode !== "off") {
        return NextResponse.json({ error: "Invalid codemode mode" }, { status: 400 });
      }
      const inlineBudget = typeof body.inlineBudget === "number" ? body.inlineBudget : 0;
      saveCodemodeSettings({ mode, inlineBudget } satisfies CodemodeUiSettings);
      return NextResponse.json(listMcpConfiguration({ cwd }));
    }

    const scope = parseScope(body.scope ?? "global");
    if (action === "import") {
      if (typeof body.raw !== "string") {
        return NextResponse.json({ error: "raw input is required" }, { status: 400 });
      }
      const parsed = parseMcpImportInput(body.raw);
      const added = parsed.map(({ name, config }) => upsertMcpServer(name, config, scope, { cwd }));
      return NextResponse.json({ added, ...listMcpConfiguration({ cwd }) });
    }

    if (action === "patch") {
      if (typeof body.name !== "string") return NextResponse.json({ error: "name is required" }, { status: 400 });
      const updated = patchMcpServer(
        body.name,
        scope,
        {
          ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
          ...(typeof body.exposure === "string" ? { exposure: body.exposure as McpExposure } : {}),
          ...(body.projectOverride === true ? { projectOverride: true } : {}),
        },
        { cwd },
      );
      return NextResponse.json({ server: updated, ...listMcpConfiguration({ cwd }) });
    }

    if (action === "add" || action === "restore") {
      if (typeof body.name !== "string" || !body.config || typeof body.config !== "object" || Array.isArray(body.config)) {
        return NextResponse.json({ error: "name and config are required" }, { status: 400 });
      }
      const saved = upsertMcpServer(body.name, body.config as Record<string, unknown>, scope, { cwd });
      return NextResponse.json({ server: saved, ...listMcpConfiguration({ cwd }) });
    }

    return NextResponse.json({ error: `Unknown action: ${action}` }, { status: 400 });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: message }, { status: message === "Access denied" ? 403 : 400 });
  }
}

export async function DELETE(req: Request) {
  try {
    const body = await req.json() as Record<string, unknown>;
    const cwd = await resolveOptionalCwd(body.cwd);
    const scope = parseScope(body.scope ?? "global");
    if (typeof body.name !== "string") return NextResponse.json({ error: "name is required" }, { status: 400 });
    const removed = deleteMcpServer(body.name, scope, { cwd });
    if (!removed) return NextResponse.json({ error: "MCP server not found" }, { status: 404 });
    return NextResponse.json({ removed, ...listMcpConfiguration({ cwd }) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: message }, { status: message === "Access denied" ? 403 : 400 });
  }
}
