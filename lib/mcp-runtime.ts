import {
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  type InlineExtension,
  type McpTransportFactory,
} from "@earendil-works/pi-coding-agent";
import { StdioTransport, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import { sanitizeProjectCommandEnvironment } from "./project-command-env";
import { readSessionToolSelection } from "./session-tool-selection";
import { PRESET_FULL } from "./tool-presets";
import type { SessionEntry } from "./types";

export const MCP_DISABLE_VARIABLE = "PI_WEB_DISABLE_MCP";
export const READ_ONLY_MCP_POLICY_EXTENSION_NAME = "pi-web-read-only-mcp";
export const SUBAGENT_MCP_POLICY_EXTENSION_NAME = "pi-web-subagent-mcp-policy";

const WRITE_CAPABLE_TOOLS = new Set(["bash", "powershell", "edit", "write"]);
const BUILTIN_CODING_TOOLS = new Set<string>([...PRESET_FULL, "powershell"]);
const MCP_TOOL_PREFIX = "mcp__";

export function isMcpDisabledByOperator(environment: NodeJS.ProcessEnv = process.env): boolean {
  const value = environment[MCP_DISABLE_VARIABLE]?.trim().toLowerCase();
  return value !== undefined && value !== "" && value !== "0" && value !== "false";
}

export function isReadOnlyToolSelection(tools: readonly string[] | undefined): boolean {
  return tools !== undefined && tools.length > 0 && !tools.some((name) => WRITE_CAPABLE_TOOLS.has(name));
}

export function isMcpToolName(name: string): boolean {
  return name.startsWith(MCP_TOOL_PREFIX);
}

function sanitizeEnvRecord(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(sanitizeProjectCommandEnvironment(env))) {
    if (typeof value === "string") result[key] = value;
  }
  return result;
}

/**
 * Transport factory that strips host secrets (`PI_WEB_PASSWORD`, `PORT`,
 * `MAGENT_RELAY_IMAGE_KEY_*`, `NEXT_*`, `NODE_ENV`) from stdio MCP servers.
 */
export function createSanitizedMcpTransportFactory(): McpTransportFactory {
  return (entry, cwd, authProvider) => {
    const config = entry.config;
    if ("url" in config && typeof config.url === "string") {
      return new StreamableHttpTransport({
        url: config.url,
        headers: config.headers,
        authProvider,
      });
    }
    const stdio = config as { command: string; args?: string[]; cwd?: string; env?: Record<string, string> };
    return new StdioTransport({
      command: stdio.command,
      args: stdio.args ?? [],
      cwd: stdio.cwd ?? cwd,
      env: { ...sanitizeEnvRecord(process.env), ...(stdio.env ?? {}) },
    });
  };
}

export function readOnlyMcpBlockReason(toolName: string): string {
  return `This session is in read-only or Plan mode, and the MCP server does not mark "${toolName}" as read-only (readOnlyHint), so the call was blocked.`;
}

export function createReadOnlyMcpPolicyExtension(isPlanMode: () => boolean = () => false): InlineExtension {
  return {
    name: READ_ONLY_MCP_POLICY_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      pi.on("tool_call", (event, ctx) => {
        if (!isMcpToolName(event.toolName)) return undefined;
        const tool = pi.getAllTools().find((candidate) => candidate.name === event.toolName);
        if (tool?.annotations?.readOnlyHint === true) return undefined;
        const selection = readSessionToolSelection(ctx.sessionManager.getEntries() as unknown as SessionEntry[]);
        if (!isPlanMode() && !isReadOnlyToolSelection(selection)) return undefined;
        return { block: true, reason: readOnlyMcpBlockReason(event.toolName) };
      });
    },
  };
}

export function createSubagentMcpPolicyExtension(getTools: () => readonly string[]): InlineExtension {
  return {
    name: SUBAGENT_MCP_POLICY_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      pi.on("tool_call", (event) => {
        if (!isMcpToolName(event.toolName)) return undefined;
        const tool = pi.getAllTools().find((candidate) => candidate.name === event.toolName);
        if (tool?.annotations?.readOnlyHint === true) return undefined;
        const codingTools = getTools().filter((name) => BUILTIN_CODING_TOOLS.has(name));
        if (!isReadOnlyToolSelection(codingTools)) return undefined;
        return { block: true, reason: readOnlyMcpBlockReason(event.toolName) };
      });
    },
  };
}

/**
 * Built-in Pi extensions for tool search, code mode, and MCP servers.
 * Uses the CLI-compatible names so project settings and overrides match Pi CLI.
 */
export function createBuiltinMcpAndCodemodeExtensions(options: {
  includeMcp: boolean;
  isPlanMode?: () => boolean;
  subagentTools?: () => readonly string[];
}): InlineExtension[] {
  const extensions: InlineExtension[] = [
    {
      name: "builtin:tool-search",
      hidden: true,
      factory: createToolSearchExtension(),
    },
    {
      name: "builtin:codemode",
      hidden: true,
      factory: createCodemodeExtension(),
    },
  ];

  if (options.includeMcp && !isMcpDisabledByOperator()) {
    extensions.push({
      name: "builtin:mcp",
      hidden: true,
      factory: createMcpExtension({
        createTransport: createSanitizedMcpTransportFactory(),
      }),
    });
    extensions.push(
      options.subagentTools
        ? createSubagentMcpPolicyExtension(options.subagentTools)
        : createReadOnlyMcpPolicyExtension(options.isPlanMode),
    );
  }

  return extensions;
}
