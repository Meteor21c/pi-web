import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import {
  McpAuthRequiredError,
  McpClient,
  StdioTransport,
  StreamableHttpTransport,
  validateMcpServerConfig,
} from "@earendil-works/pi-mcp";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { sanitizeProjectCommandEnvironment } from "./project-command-env";
import { getProjectTrustStatus } from "./project-trust";

export type McpExposure = "codemode" | "deferred" | "direct" | "hidden";
export type McpScope = "global" | "project";
export type CodemodeUiMode = "auto" | "on" | "only" | "off";

export interface McpServerRecord {
  name: string;
  scope: McpScope;
  config: Record<string, unknown>;
  enabled: boolean;
  exposure: McpExposure;
  transport: "stdio" | "http";
  summary: string;
  overrideOnly?: boolean;
  hasProjectOverride?: boolean;
  projectEnabled?: boolean;
  projectExposure?: McpExposure;
}

export interface CodemodeUiSettings {
  mode: CodemodeUiMode;
  inlineBudget: number;
}

export interface McpTestToolInfo {
  name: string;
  description?: string;
  readOnlyHint: boolean;
}

export interface McpTestResult {
  ok: boolean;
  tools: McpTestToolInfo[];
  resourceCount: number;
  authRequired?: boolean;
  error?: string;
}

const VALID_EXPOSURES = new Set<McpExposure>(["codemode", "deferred", "direct", "hidden"]);
const MASKED_SECRET = "••••••••";
const SECRET_KEY_RE = /(?:key|token|secret|password|auth|bearer|cookie|credential)/i;
const TEST_TIMEOUT_MS = 12_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function globalMcpConfigPath(agentDir = getAgentDir()): string {
  return join(agentDir, "mcp.json");
}

export function projectMcpConfigPath(cwd: string): string {
  return join(resolve(cwd), ".pi", "mcp.json");
}

function readJsonObject(filePath: string): { data: Record<string, unknown>; error?: string } {
  if (!existsSync(filePath)) return { data: {} };
  try {
    const raw = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    if (!raw.trim()) return { data: {} };
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return { data: {}, error: `${filePath}: expected JSON object` };
    return { data: parsed };
  } catch (error) {
    return { data: {}, error: `${filePath}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function writeJsonObject(filePath: string, data: Record<string, unknown>): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writePrivateFileAtomicSync(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

function normalizeExposure(value: unknown): McpExposure {
  if (value === "codemode-deferred") return "codemode";
  return typeof value === "string" && VALID_EXPOSURES.has(value as McpExposure)
    ? value as McpExposure
    : "codemode";
}

function serverSummary(config: Record<string, unknown>): string {
  if (typeof config.url === "string" && config.url.trim()) return config.url.trim();
  if (typeof config.command === "string" && config.command.trim()) {
    const args = Array.isArray(config.args) ? config.args.filter((a): a is string => typeof a === "string") : [];
    return [config.command.trim(), ...args].join(" ").slice(0, 120);
  }
  return typeof config.description === "string" ? config.description : "";
}

export function redactMcpServerConfig(config: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...config };
  if (isRecord(copy.env)) {
    copy.env = Object.fromEntries(
      Object.entries(copy.env).map(([k, v]) => [
        k,
        typeof v === "string" && v.length > 0 && !v.startsWith("$") && SECRET_KEY_RE.test(k) ? MASKED_SECRET : v,
      ]),
    );
  }
  if (isRecord(copy.headers)) {
    copy.headers = Object.fromEntries(
      Object.entries(copy.headers).map(([k, v]) => [
        k,
        typeof v === "string" && v.length > 0 && !v.startsWith("$") && SECRET_KEY_RE.test(k) ? MASKED_SECRET : v,
      ]),
    );
  }
  return copy;
}

function preserveRedactedSecrets(
  incoming: Record<string, unknown>,
  existing: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!existing) return incoming;
  const next = { ...incoming };
  for (const field of ["env", "headers"] as const) {
    if (!isRecord(next[field]) || !isRecord(existing[field])) continue;
    const prevMap = existing[field] as Record<string, unknown>;
    next[field] = Object.fromEntries(
      Object.entries(next[field] as Record<string, unknown>).map(([k, v]) => [
        k,
        v === MASKED_SECRET && typeof prevMap[k] === "string" ? prevMap[k] : v,
      ]),
    );
  }
  return next;
}

export function assertValidServerName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(trimmed)) {
    throw new Error("Server name must start with a letter or digit and use only letters, digits, '.', '_' or '-'");
  }
  return trimmed;
}

function isOverrideEntry(config: Record<string, unknown>): boolean {
  return typeof config.command !== "string" && typeof config.url !== "string" && typeof config.type !== "string";
}

export function validateScopedServerConfig(
  name: string,
  config: Record<string, unknown>,
  scope: McpScope,
): Record<string, unknown> {
  assertValidServerName(name);
  if (scope === "project" && "auth" in config && config.auth !== undefined) {
    throw new Error('Project .pi/mcp.json cannot set "auth"; configure provider auth in global mcp.json instead');
  }
  if (isOverrideEntry(config)) {
    if (scope !== "project") {
      throw new Error("Global MCP server requires either a command (stdio) or url (http)");
    }
    return config;
  }
  const validation = validateMcpServerConfig(name, config);
  if (validation.kind === "invalid") {
    throw new Error(`Invalid MCP server "${name}": ${validation.error}`);
  }
  return config;
}

export function listMcpConfiguration(options: {
  cwd?: string | null;
  agentDir?: string;
}): {
  servers: McpServerRecord[];
  errors: string[];
  codemode: CodemodeUiSettings;
  projectTrusted: boolean;
} {
  const agentDir = options.agentDir ?? getAgentDir();
  const errors: string[] = [];
  const globalRead = readJsonObject(globalMcpConfigPath(agentDir));
  if (globalRead.error) errors.push(globalRead.error);
  const globalServers = isRecord(globalRead.data.mcpServers) ? globalRead.data.mcpServers : {};

  let projectServers: Record<string, unknown> = {};
  let projectTrusted = true;
  if (options.cwd) {
    projectTrusted = getProjectTrustStatus(options.cwd, agentDir).trusted;
    const projectRead = readJsonObject(projectMcpConfigPath(options.cwd));
    if (projectRead.error) errors.push(projectRead.error);
    projectServers = isRecord(projectRead.data.mcpServers) ? projectRead.data.mcpServers : {};
  }

  const servers: McpServerRecord[] = [];
  for (const [name, raw] of Object.entries(globalServers)) {
    if (!isRecord(raw)) continue;
    const projectEntry = isRecord(projectServers[name]) ? projectServers[name] as Record<string, unknown> : undefined;
    const hasOverride = Boolean(projectEntry && isOverrideEntry(projectEntry));
    const transport: "stdio" | "http" = typeof raw.url === "string" ? "http" : "stdio";
    servers.push({
      name,
      scope: "global",
      config: redactMcpServerConfig(raw),
      enabled: raw.enabled !== false,
      exposure: normalizeExposure(raw.exposure),
      transport,
      summary: serverSummary(raw),
      ...(hasOverride ? {
        hasProjectOverride: true,
        projectEnabled: typeof projectEntry?.enabled === "boolean" ? projectEntry.enabled : raw.enabled !== false,
        projectExposure: projectEntry?.exposure ? normalizeExposure(projectEntry.exposure) : normalizeExposure(raw.exposure),
      } : {}),
    });
  }

  for (const [name, raw] of Object.entries(projectServers)) {
    if (!isRecord(raw)) continue;
    if (isOverrideEntry(raw) && name in globalServers) continue;
    const transport: "stdio" | "http" = typeof raw.url === "string" ? "http" : "stdio";
    servers.push({
      name,
      scope: "project",
      config: redactMcpServerConfig(raw),
      enabled: raw.enabled !== false,
      exposure: normalizeExposure(raw.exposure),
      transport,
      summary: serverSummary(raw),
      ...(isOverrideEntry(raw) ? { overrideOnly: true } : {}),
    });
  }

  return {
    servers: servers.sort((a, b) => a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name)),
    errors,
    codemode: readCodemodeSettings(agentDir),
    projectTrusted,
  };
}

export function readRawMcpServerConfig(
  name: string,
  scope: McpScope,
  options: { cwd?: string | null; agentDir?: string } = {},
): Record<string, unknown> | null {
  const agentDir = options.agentDir ?? getAgentDir();
  const filePath = scope === "project"
    ? (options.cwd ? projectMcpConfigPath(options.cwd) : null)
    : globalMcpConfigPath(agentDir);
  if (!filePath) return null;
  const { data } = readJsonObject(filePath);
  const map = isRecord(data.mcpServers) ? data.mcpServers : {};
  return isRecord(map[name]) ? map[name] as Record<string, unknown> : null;
}

export function upsertMcpServer(
  name: string,
  config: Record<string, unknown>,
  scope: McpScope,
  options: { cwd?: string | null; agentDir?: string } = {},
): McpServerRecord {
  const validName = assertValidServerName(name);
  const agentDir = options.agentDir ?? getAgentDir();
  const filePath = scope === "project"
    ? (() => {
        if (!options.cwd) throw new Error("Project cwd is required for project-scoped MCP servers");
        return projectMcpConfigPath(options.cwd);
      })()
    : globalMcpConfigPath(agentDir);
  const { data, error } = readJsonObject(filePath);
  if (error) throw new Error(error);
  const map = isRecord(data.mcpServers) ? { ...data.mcpServers } : {};
  const existing = isRecord(map[validName]) ? map[validName] as Record<string, unknown> : undefined;
  const merged = preserveRedactedSecrets(config, existing);
  validateScopedServerConfig(validName, merged, scope);
  map[validName] = merged;
  writeJsonObject(filePath, { ...data, mcpServers: map });
  return {
    name: validName,
    scope,
    config: redactMcpServerConfig(merged),
    enabled: merged.enabled !== false,
    exposure: normalizeExposure(merged.exposure),
    transport: typeof merged.url === "string" ? "http" : "stdio",
    summary: serverSummary(merged),
  };
}

export function patchMcpServer(
  name: string,
  scope: McpScope,
  patch: { enabled?: boolean; exposure?: McpExposure; projectOverride?: boolean },
  options: { cwd?: string | null; agentDir?: string } = {},
): McpServerRecord {
  const validName = assertValidServerName(name);
  const agentDir = options.agentDir ?? getAgentDir();
  const targetScope: McpScope = patch.projectOverride ? "project" : scope;
  const filePath = targetScope === "project"
    ? (() => {
        if (!options.cwd) throw new Error("Project cwd is required for project MCP overrides");
        return projectMcpConfigPath(options.cwd);
      })()
    : globalMcpConfigPath(agentDir);
  const { data, error } = readJsonObject(filePath);
  if (error) throw new Error(error);
  const map = isRecord(data.mcpServers) ? { ...data.mcpServers } : {};
  const current = isRecord(map[validName]) ? { ...(map[validName] as Record<string, unknown>) } : {};
  if (!patch.projectOverride && Object.keys(current).length === 0) {
    throw new Error(`MCP server not found: ${validName}`);
  }
  if (typeof patch.enabled === "boolean") current.enabled = patch.enabled;
  if (patch.exposure && VALID_EXPOSURES.has(patch.exposure)) current.exposure = patch.exposure;
  validateScopedServerConfig(validName, current, targetScope);
  map[validName] = current;
  writeJsonObject(filePath, { ...data, mcpServers: map });
  return {
    name: validName,
    scope: targetScope,
    config: redactMcpServerConfig(current),
    enabled: current.enabled !== false,
    exposure: normalizeExposure(current.exposure),
    transport: typeof current.url === "string" ? "http" : "stdio",
    summary: serverSummary(current),
  };
}

export function deleteMcpServer(
  name: string,
  scope: McpScope,
  options: { cwd?: string | null; agentDir?: string } = {},
): { name: string; scope: McpScope; previousConfig: Record<string, unknown> } | null {
  const validName = assertValidServerName(name);
  const agentDir = options.agentDir ?? getAgentDir();
  const filePath = scope === "project"
    ? (options.cwd ? projectMcpConfigPath(options.cwd) : null)
    : globalMcpConfigPath(agentDir);
  if (!filePath || !existsSync(filePath)) return null;
  const { data, error } = readJsonObject(filePath);
  if (error) throw new Error(error);
  const map = isRecord(data.mcpServers) ? { ...data.mcpServers } : {};
  if (!isRecord(map[validName])) return null;
  const previousConfig = map[validName] as Record<string, unknown>;
  delete map[validName];
  writeJsonObject(filePath, { ...data, mcpServers: map });
  return { name: validName, scope, previousConfig };
}

function tokenizeCommand(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        current += input[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else if (ch === "\\" && i + 1 < input.length) {
      current += input[++i];
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function deriveServerName(candidate: string): string {
  const cleaned = candidate
    .replace(/^https?:\/\//i, "")
    .replace(/^@[^/]+\//, "")
    .replace(/^server-/, "")
    .replace(/^mcp-server-/, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return cleaned && /^[A-Za-z0-9]/.test(cleaned) ? cleaned : "mcp-server";
}

/**
 * Parse pasted JSON (`mcpServers` object or single server), `pi mcp add` /
 * `claude mcp add` CLI commands, `npx`/`uvx` commands, or an HTTP(S) URL.
 */
export function parseMcpImportInput(raw: string): Array<{ name: string; config: Record<string, unknown> }> {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Paste a JSON configuration, CLI command, or MCP server URL");

  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(`Invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!isRecord(parsed)) throw new Error("Expected a JSON object");
    if (isRecord(parsed.mcpServers)) {
      const entries = Object.entries(parsed.mcpServers).filter(([, v]) => isRecord(v));
      if (entries.length === 0) throw new Error("mcpServers contains no server definitions");
      return entries.map(([name, config]) => ({ name: assertValidServerName(name), config: config as Record<string, unknown> }));
    }
    if (typeof parsed.command === "string" || typeof parsed.url === "string") {
      const name = typeof parsed.name === "string" && parsed.name.trim()
        ? assertValidServerName(parsed.name)
        : deriveServerName(typeof parsed.url === "string" ? parsed.url : String(parsed.command));
      const { name: _ignored, ...rest } = parsed;
      void _ignored;
      return [{ name, config: rest }];
    }
    const entries = Object.entries(parsed).filter(([, v]) => isRecord(v) && (typeof v.command === "string" || typeof v.url === "string"));
    if (entries.length > 0) {
      return entries.map(([name, config]) => ({ name: assertValidServerName(name), config: config as Record<string, unknown> }));
    }
    throw new Error("Could not find any MCP server definition with command or url in JSON");
  }

  if (/^https?:\/\/\S+$/i.test(trimmed)) {
    const url = new URL(trimmed);
    return [{ name: deriveServerName(url.hostname.split(".")[0] || url.hostname), config: { url: trimmed, exposure: "codemode" } }];
  }

  const tokens = tokenizeCommand(trimmed);
  const env: Record<string, string> = {};
  let index = 0;
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) {
    const eq = tokens[index].indexOf("=");
    env[tokens[index].slice(0, eq)] = tokens[index].slice(eq + 1);
    index += 1;
  }
  const rest = tokens.slice(index);
  if (rest.length === 0) throw new Error("No command found in input");

  // `pi mcp add <name> ...` or `claude mcp add <name> ...`
  if ((rest[0] === "pi" || rest[0] === "claude") && rest[1] === "mcp" && rest[2] === "add") {
    const headers: Record<string, string> = {};
    let exposure: McpExposure | undefined;
    const positionals: string[] = [];
    let afterDoubleDash = false;
    const commandArgs: string[] = [];
    for (let i = 3; i < rest.length; i += 1) {
      const tok = rest[i];
      if (afterDoubleDash) {
        commandArgs.push(tok);
        continue;
      }
      if (tok === "--") {
        afterDoubleDash = true;
        continue;
      }
      if ((tok === "-e" || tok === "--env") && i + 1 < rest.length) {
        const pair = rest[++i];
        const eq = pair.indexOf("=");
        if (eq > 0) env[pair.slice(0, eq)] = pair.slice(eq + 1);
        continue;
      }
      if ((tok === "-H" || tok === "--header") && i + 1 < rest.length) {
        const pair = rest[++i];
        const colon = pair.indexOf(":");
        if (colon > 0) headers[pair.slice(0, colon).trim()] = pair.slice(colon + 1).trim();
        continue;
      }
      if (tok === "--exposure" && i + 1 < rest.length) {
        exposure = normalizeExposure(rest[++i]);
        continue;
      }
      if (tok === "--transport" || tok === "-t" || tok === "--scope" || tok === "-s") {
        i += 1;
        continue;
      }
      positionals.push(tok);
    }
    const name = positionals[0];
    if (!name) throw new Error("Missing server name in mcp add command");
    const target = commandArgs.length > 0 ? commandArgs : positionals.slice(1);
    if (target.length === 0) throw new Error("Missing server URL or command in mcp add");
    if (target.length === 1 && /^https?:\/\//i.test(target[0])) {
      return [{
        name: assertValidServerName(name),
        config: {
          url: target[0],
          ...(Object.keys(headers).length ? { headers } : {}),
          ...(exposure ? { exposure } : {}),
        },
      }];
    }
    return [{
      name: assertValidServerName(name),
      config: {
        command: target[0],
        ...(target.length > 1 ? { args: target.slice(1) } : {}),
        ...(Object.keys(env).length ? { env } : {}),
        ...(exposure ? { exposure } : {}),
      },
    }];
  }

  // Generic command like `npx -y @modelcontextprotocol/server-filesystem .`
  const pkgArg = rest.slice(1).find((token) => !token.startsWith("-")) ?? rest[0];
  return [{
    name: deriveServerName(pkgArg),
    config: {
      command: rest[0],
      ...(rest.length > 1 ? { args: rest.slice(1) } : {}),
      ...(Object.keys(env).length ? { env } : {}),
      exposure: "codemode",
    },
  }];
}

export function readCodemodeSettings(agentDir = getAgentDir()): CodemodeUiSettings {
  const filePath = join(agentDir, "settings.json");
  const { data } = readJsonObject(filePath);
  const cm = isRecord(data.codemode) ? data.codemode : {};
  const defaultTools = Array.isArray(data.defaultTools)
    ? data.defaultTools.filter((item): item is string => typeof item === "string")
    : [];
  const rawMode = cm.mode;
  let mode: CodemodeUiMode = "auto";
  if (rawMode === "only") mode = "only";
  else if (rawMode === "off" || defaultTools.includes("-codemode")) mode = "off";
  else if (rawMode === "on" || defaultTools.includes("+codemode") || defaultTools.includes("codemode")) mode = "on";
  const inlineBudget = typeof cm.inlineBudget === "number" && Number.isFinite(cm.inlineBudget) && cm.inlineBudget >= 0
    ? Math.floor(cm.inlineBudget)
    : 0;
  return { mode, inlineBudget };
}

export function saveCodemodeSettings(
  next: CodemodeUiSettings,
  agentDir = getAgentDir(),
): CodemodeUiSettings {
  const filePath = join(agentDir, "settings.json");
  const { data } = readJsonObject(filePath);
  const inlineBudget = Math.max(0, Math.min(32_000, Math.floor(Number.isFinite(next.inlineBudget) ? next.inlineBudget : 0)));
  const currentCm = isRecord(data.codemode) ? { ...data.codemode } : {};
  const defaultTools = Array.isArray(data.defaultTools)
    ? data.defaultTools.filter((item): item is string => typeof item === "string" && item !== "+codemode" && item !== "-codemode" && item !== "codemode")
    : [];

  if (next.mode === "only") {
    currentCm.mode = "only";
    defaultTools.push("+codemode");
  } else if (next.mode === "on") {
    currentCm.mode = "on";
    defaultTools.push("+codemode");
  } else if (next.mode === "off") {
    currentCm.mode = "off";
    defaultTools.push("-codemode");
  } else {
    delete currentCm.mode;
  }
  if (inlineBudget > 0) currentCm.inlineBudget = inlineBudget;
  else delete currentCm.inlineBudget;

  const updated: Record<string, unknown> = { ...data };
  if (Object.keys(currentCm).length > 0) updated.codemode = currentCm;
  else delete updated.codemode;
  if (defaultTools.length > 0) updated.defaultTools = defaultTools;
  else delete updated.defaultTools;

  writeJsonObject(filePath, updated);
  // Touch SettingsManager so any in-process cached settings notice the change on next reload.
  void SettingsManager;
  return { mode: next.mode, inlineBudget };
}

function stringRecord(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string") result[key] = value;
  }
  return result;
}

export async function testMcpServerConnection(
  config: Record<string, unknown>,
  cwd?: string | null,
): Promise<McpTestResult> {
  const validation = validateMcpServerConfig("test", config);
  if (validation.kind === "invalid") {
    return { ok: false, tools: [], resourceCount: 0, error: validation.error };
  }
  const signal = AbortSignal.timeout(TEST_TIMEOUT_MS);
  const transport = validation.kind === "http"
    ? new StreamableHttpTransport({
        url: validation.config.url,
        headers: validation.config.headers ? stringRecord(validation.config.headers) : undefined,
      })
    : new StdioTransport({
        command: validation.config.command,
        args: validation.config.args ?? [],
        cwd: validation.config.cwd ?? cwd ?? process.cwd(),
        env: {
          ...stringRecord(sanitizeProjectCommandEnvironment(process.env)),
          ...stringRecord(validation.config.env),
        },
      });
  const client = new McpClient({
    name: "MeteorAgent",
    version: "1.0.0",
    connectTimeoutMs: TEST_TIMEOUT_MS,
    requestTimeoutMs: TEST_TIMEOUT_MS,
  });
  try {
    await client.connect(transport);
    const [toolsList, resourcesList] = await Promise.all([
      client.listTools({ signal }).catch(() => []),
      client.listResources({ signal }).catch(() => []),
    ]);
    const tools: McpTestToolInfo[] = toolsList.map((tool) => ({
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      readOnlyHint: tool.annotations?.readOnlyHint === true,
    }));
    return {
      ok: true,
      tools,
      resourceCount: resourcesList.length,
    };
  } catch (error) {
    if (error instanceof McpAuthRequiredError) {
      return { ok: false, tools: [], resourceCount: 0, authRequired: true, error: error.message };
    }
    return {
      ok: false,
      tools: [],
      resourceCount: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await client.close().catch(() => {});
  }
}
