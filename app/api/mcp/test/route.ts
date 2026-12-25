import { NextResponse } from "next/server";
import { existsSync } from "node:fs";
import { getWorkspaceConfigurationRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { readRawMcpServerConfig, testMcpServerConnection, type McpScope } from "@/lib/mcp-config";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  try {
    const body = await req.json() as Record<string, unknown>;
    let cwd: string | null = null;
    if (typeof body.cwd === "string" && body.cwd.trim()) {
      cwd = body.cwd.trim();
      if (!existsSync(cwd) || !isExistingFilePathAllowed(cwd, await getWorkspaceConfigurationRoots())) {
        return NextResponse.json({ error: "Access denied" }, { status: 403 });
      }
    }

    let config: Record<string, unknown> | null = null;
    if (typeof body.name === "string" && (body.scope === "global" || body.scope === "project")) {
      config = readRawMcpServerConfig(body.name, body.scope as McpScope, { cwd });
      if (!config) return NextResponse.json({ error: `MCP server not found: ${body.name}` }, { status: 404 });
    } else if (body.config && typeof body.config === "object" && !Array.isArray(body.config)) {
      config = body.config as Record<string, unknown>;
    }
    if (!config) return NextResponse.json({ error: "Server name+scope or config is required" }, { status: 400 });

    const result = await testMcpServerConnection(config, cwd);
    return NextResponse.json(result);
  } catch (error) {
    return NextResponse.json(
      { ok: false, tools: [], resourceCount: 0, error: error instanceof Error ? error.message : String(error) },
      { status: 400 },
    );
  }
}
