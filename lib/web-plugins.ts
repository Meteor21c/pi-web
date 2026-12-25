import { readFileSync, realpathSync, statSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, extname, isAbsolute, relative, resolve } from "node:path";

// Extension Web Cards (ADR 0008): a Pi extension registers a browser card for
// one of its tools via `pi-web/v1/tool-card`, and hands a `ctx.ui.custom`
// request to a tool or command card via `pi-web/v1/claim-ui`.
// Modules are strictly bounded to the extension's own directory.

export const WEB_CARD_CHANNEL = "pi-web/v1/tool-card";
export const WEB_CLAIM_CHANNEL = "pi-web/v1/claim-ui";

/** Maximum allowed size for a single self-contained card module. */
export const WEB_CARD_MAX_BYTES = 2 * 1024 * 1024;
const MODULE_EXTENSIONS = new Set([".js", ".mjs", ".ts", ".mts"]);
const TYPESCRIPT_EXTENSIONS = new Set([".ts", ".mts"]);
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

export type WebPluginEventBus = {
  on(channel: string, handler: (data: unknown) => void): () => void;
};

export type WebCardRegistration = { tool: string; entry: string };

export type WebCardModuleRef = {
  /** Extension root directory (package root or extension file directory). */
  root: string;
  /** Absolute path of the card module inside `root`. */
  entry: string;
};

export type WebCard = WebCardModuleRef & { tool: string };

export type WebCardPlacement = "float" | "panel";

export type WebCardClaim =
  | { toolCallId: string }
  | {
      entry: string;
      placement: WebCardPlacement;
      props?: () => unknown;
      onMessage?: (message: unknown) => void;
    };

export function isWebCardToolName(value: unknown): value is string {
  return typeof value === "string" && TOOL_NAME_PATTERN.test(value);
}

function isEntry(entry: unknown): entry is string {
  return typeof entry === "string" && entry.length > 0 && entry.length <= 1024 && !entry.includes("\0");
}

export function parseToolCardMessage(data: unknown): WebCardRegistration | null {
  if (!data || typeof data !== "object") return null;
  const { tool, entry } = data as { tool?: unknown; entry?: unknown };
  if (!isWebCardToolName(tool) || !isEntry(entry)) return null;
  return { tool, entry };
}

export function parseClaimMessage(data: unknown): WebCardClaim | null {
  if (!data || typeof data !== "object") return null;
  const { toolCallId, entry, placement, props, onMessage } = data as {
    toolCallId?: unknown;
    entry?: unknown;
    placement?: unknown;
    props?: unknown;
    onMessage?: unknown;
  };
  if (toolCallId !== undefined) {
    return typeof toolCallId === "string" && toolCallId.length > 0 && toolCallId.length <= 512
      ? { toolCallId }
      : null;
  }
  if (!isEntry(entry)) return null;
  if (placement !== undefined && placement !== "float" && placement !== "panel") return null;
  return {
    entry,
    placement: placement ?? "float",
    ...(typeof props === "function" ? { props: props as () => unknown } : {}),
    ...(typeof onMessage === "function" ? { onMessage: onMessage as (message: unknown) => void } : {}),
  };
}

/**
 * Listens on a session's Pi EventBus before extensions are loaded so tool-card
 * registrations and `claim-ui` handoffs are captured cleanly.
 */
export class WebPluginHost {
  private readonly registrations = new Map<string, string>();
  private claimHandler: ((claim: WebCardClaim) => void) | null = null;

  constructor(bus: WebPluginEventBus) {
    bus.on(WEB_CARD_CHANNEL, (data) => {
      const registration = parseToolCardMessage(data);
      if (registration) this.registrations.set(registration.tool, registration.entry);
    });
    bus.on(WEB_CLAIM_CHANNEL, (data) => {
      const claim = parseClaimMessage(data);
      if (claim) this.claimHandler?.(claim);
    });
  }

  onClaim(handler: ((claim: WebCardClaim) => void) | null): void {
    this.claimHandler = handler;
  }

  getRegistrations(): ReadonlyMap<string, string> {
    return this.registrations;
  }
}

type SourceInfoLike = { path?: unknown; origin?: unknown; baseDir?: unknown };

function isSyntheticPath(filePath: string): boolean {
  return filePath.startsWith("builtin:") || (filePath.startsWith("<") && filePath.endsWith(">"));
}

function isDirectoryPath(filePath: string): boolean {
  try {
    return statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Determines the allowed filesystem root for a loaded extension's web card
 * modules. Built-in and inline extensions have no disk root.
 */
export function webCardRoot(
  sourceInfo: unknown,
  isDirectory: (filePath: string) => boolean = isDirectoryPath,
): string | null {
  if (!sourceInfo || typeof sourceInfo !== "object") return null;
  const { path: extPath, origin, baseDir } = sourceInfo as SourceInfoLike;
  if (typeof extPath !== "string" || extPath.length === 0 || isSyntheticPath(extPath) || !isAbsolute(extPath)) {
    return null;
  }
  if (
    origin === "package"
    && typeof baseDir === "string"
    && isAbsolute(baseDir)
    && (baseDir === extPath || isWithin(baseDir, extPath))
  ) {
    return baseDir;
  }
  return isDirectory(extPath) ? extPath : dirname(extPath);
}

export function resolveWebCardModule(sourceInfo: unknown, entry: string): WebCardModuleRef | null {
  const root = webCardRoot(sourceInfo);
  if (!root || isAbsolute(entry)) return null;
  const entryPath = resolve(root, entry);
  if (!isWithin(root, entryPath) || !MODULE_EXTENSIONS.has(extname(entryPath).toLowerCase())) return null;
  return { root, entry: entryPath };
}

export function resolveWebCards(
  registrations: ReadonlyMap<string, string>,
  tools: readonly { name: string; sourceInfo?: unknown }[],
): Map<string, WebCard> {
  const cards = new Map<string, WebCard>();
  if (registrations.size === 0) return cards;
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  for (const [tool, entry] of registrations) {
    const info = byName.get(tool);
    if (!info) continue;
    const card = resolveWebCardModule(info.sourceInfo, entry);
    if (card) cards.set(tool, { tool, ...card });
  }
  return cards;
}

declare global {
  var __piWebCardsByCwd: Map<string, Map<string, WebCard>> | undefined;
}

function cardsByCwd(): Map<string, Map<string, WebCard>> {
  globalThis.__piWebCardsByCwd ??= new Map();
  return globalThis.__piWebCardsByCwd;
}

export function rememberWebCards(cwd: string, cards: ReadonlyMap<string, WebCard>): void {
  if (!cwd) return;
  if (cards.size === 0) cardsByCwd().delete(cwd);
  else cardsByCwd().set(cwd, new Map(cards));
}

export function recalledWebCards(cwd: string): Map<string, WebCard> {
  return new Map(cardsByCwd().get(cwd) ?? []);
}

export type WebCardModule =
  | { ok: true; code: string; version: string }
  | { ok: false; status: number; error: string };

const moduleCache = new Map<string, { key: string; code: string }>();

/**
 * Reads a card module safely inside its real extension root, stripping
 * TypeScript type annotations via Node's native `stripTypeScriptTypes`.
 */
export function readWebCardModule(card: WebCardModuleRef): WebCardModule {
  let realRoot: string;
  let realEntry: string;
  try {
    realRoot = realpathSync(card.root);
    realEntry = realpathSync(card.entry);
  } catch {
    return { ok: false, status: 404, error: "Card module not found" };
  }
  if (!isWithin(realRoot, realEntry)) {
    return { ok: false, status: 404, error: "Card module not found" };
  }
  let stats;
  try {
    stats = statSync(realEntry);
  } catch {
    return { ok: false, status: 404, error: "Card module not found" };
  }
  if (!stats.isFile()) return { ok: false, status: 404, error: "Card module not found" };
  if (stats.size > WEB_CARD_MAX_BYTES) {
    return { ok: false, status: 413, error: "Card module is too large" };
  }
  const version = `${Math.trunc(stats.mtimeMs)}-${stats.size}`;
  const cached = moduleCache.get(realEntry);
  if (cached && cached.key === version) {
    return { ok: true, code: cached.code, version };
  }
  let source = readFileSync(realEntry, "utf8");
  if (TYPESCRIPT_EXTENSIONS.has(extname(realEntry).toLowerCase())) {
    try {
      source = stripTypeScriptTypes(source);
    } catch (error) {
      return {
        ok: false,
        status: 422,
        error: `TypeScript strip failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  moduleCache.set(realEntry, { key: version, code: source });
  return { ok: true, code: source, version };
}
