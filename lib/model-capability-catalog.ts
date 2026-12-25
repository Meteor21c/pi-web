import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  AUTO_ONLY_THINKING_LEVEL_MAP,
  readModelInput,
  type ModelCapabilities,
} from "./model-capabilities";
import { recommendModelCatalogPreset, type ModelCatalogEntry } from "./model-catalog";
import { loadCatalog } from "./model-catalog-fetch";
import { readContextWindowTokens } from "./relay-model-policy";
import { readOutputTokenLimit } from "./relay-output-policy";

interface ModelLookup {
  id: string;
  provider?: string;
  baseUrl?: string;
  api?: string;
}

type BuiltinModel = Model<Api>;
const canonicalProviders = new Set(["openai", "openai-codex", "anthropic", "google", "xai", "deepseek"]);
let exactModels: Map<string, BuiltinModel[]> | undefined;

function canonicalModelId(id: string): string {
  return id.trim().toLowerCase().replace(/^claude-fable-5\.([12])$/, "claude-fable-5-$1");
}

function exactBuiltinModels(id: string): BuiltinModel[] {
  if (!exactModels) {
    exactModels = new Map();
    for (const provider of getBuiltinProviders()) {
      for (const model of getBuiltinModels(provider)) {
        const key = model.id.toLowerCase();
        const matches = exactModels.get(key);
        if (matches) matches.push(model);
        else exactModels.set(key, [model]);
      }
    }
  }
  return exactModels.get(id.trim().toLowerCase()) ?? [];
}

export function canonicalAnthropicModel(id: string): Model<"anthropic-messages"> | undefined {
  return exactBuiltinModels(canonicalModelId(id)).find((model): model is Model<"anthropic-messages"> =>
    model.provider === "anthropic" && model.api === "anthropic-messages");
}

/** Keep the Anthropic thinking format without inheriting direct-provider features. */
export function canonicalAnthropicThinkingCompat(id: string): { forceAdaptiveThinking: true } | undefined {
  return canonicalAnthropicModel(id)?.compat?.forceAdaptiveThinking === true
    ? { forceAdaptiveThinking: true } : undefined;
}

function canonicalProviderForApi(normalized: string, api: string | undefined): string | undefined {
  return api === "anthropic-messages" ? "anthropic"
    : api === "openai-responses" ? "openai"
    : api === "openai-completions" && /^(?:gpt-|codex(?:-|$))/.test(normalized) ? "openai"
    : api === "openai-completions" && /^deepseek-/.test(normalized) ? "deepseek"
    : api === "openai-completions" && /^(?:gemini-|gemma-)/.test(normalized) ? "google"
    : api === "openai-completions" && /^grok-/.test(normalized) ? "xai" : undefined;
}

/** Use the exact bundled preset for the selected route's Auto window. */
export function canonicalModelContextWindow(
  id: string,
  api: string | undefined,
  groupName?: string,
  catalog: readonly ModelCatalogEntry[] = [],
): number | undefined {
  const normalized = canonicalModelId(id);
  const provider = canonicalProviderForApi(normalized, api);
  const models = exactBuiltinModels(normalized);
  if (provider === "openai" && /^codex(?:$|[^a-z0-9])/i.test(groupName?.trim() ?? "")) {
    const codex = readContextWindowTokens(catalog.find((entry) =>
      entry.providerId === "openai-codex" && canonicalModelId(entry.id) === normalized)?.contextWindow)
      ?? readContextWindowTokens(models.find((entry) => entry.provider === "openai-codex")?.contextWindow);
    if (codex !== undefined) return codex;
  }
  return readContextWindowTokens(catalog.find((entry) =>
    entry.providerId === provider && canonicalModelId(entry.id) === normalized)?.contextWindow)
    ?? readContextWindowTokens(models.find((entry) => entry.provider === provider)?.contextWindow);
}

/** A model spec is not a relay entitlement; only use exact canonical entries,
 * never another intermediary's limits or a fuzzy match. */
export function canonicalModelOutputTokenLimit(id: string, api: string | undefined, catalog: readonly ModelCatalogEntry[] = []): number | undefined {
  const normalized = canonicalModelId(id);
  const provider = canonicalProviderForApi(normalized, api);
  if (!provider) return undefined;
  // The publisher's model limit belongs to the model, not the wire encoding
  // selected in a relay group (e.g. a GPT switched to Chat Completions).
  const builtin = exactBuiltinModels(normalized).find((entry) => entry.provider === provider);
  const bounds = catalog
    .filter((entry) => entry.providerId === provider && [id.trim().toLowerCase(), normalized].includes(entry.id.trim().toLowerCase()))
    .flatMap((entry) => {
      const bound = readOutputTokenLimit(entry.maxTokens);
      return bound === undefined ? [] : [bound];
    });
  // The bundled directory is available offline. If both sources publish
  // values, stay within both rather than assuming the larger one is usable.
  const builtinLimit = readOutputTokenLimit(builtin?.maxTokens);
  if (builtinLimit !== undefined) bounds.push(builtinLimit);
  return bounds.length ? Math.min(...bounds) : undefined;
}

function hostname(url: string | undefined): string | undefined {
  try { return url ? new URL(url).hostname : undefined; } catch { return undefined; }
}

function agreement<T>(values: T[], key: (value: T) => string): T | undefined {
  const counts = new Map<string, number>();
  for (const value of values) {
    const name = key(value);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return values.find((value) => (counts.get(key(value)) ?? 0) / values.length >= 0.6);
}

export function builtinModelCapabilities({ id, provider, baseUrl, api }: ModelLookup): ModelCapabilities {
  const normalizedId = canonicalModelId(id);
  const matches = exactBuiltinModels(normalizedId);
  const direct = matches.find((model) => model.provider === provider)
    ?? matches.find((model) => baseUrl && hostname(model.baseUrl) === hostname(baseUrl))
    ?? matches.find((model) => canonicalProviders.has(model.provider));
  if (direct) return {
    reasoning: direct.reasoning,
    input: readModelInput(direct.input),
    thinkingLevelMap: direct.thinkingLevelMap ? { ...direct.thinkingLevelMap } : {},
  };

  // Pi 1.6 removed this retired catalog ID, but relay groups may still list it.
  // Preserve its previous text-only default until the relay reports capabilities.
  if (normalizedId === "deepseek-v4-flash" && matches.length === 0) {
    return { reasoning: true, input: ["text"] };
  }

  // The direct Anthropic catalog retired these IDs in Pi 1.8. Relays can
  // still advertise them and use the SDK's legacy token-budget controls.
  if (normalizedId === "claude-sonnet-4-5" || normalizedId === "claude-sonnet-4-5-20250929") {
    return { reasoning: true, input: ["text", "image"], thinkingLevelMap: {} };
  }

  if (normalizedId === "deepseek-v4-flash-vision-exp") {
    return {
      reasoning: true,
      input: ["text", "image"],
      thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high", max: "max" },
    };
  }

  // This exact relay alias has been shipped since the M0 catalog. The public
  // SDK lists its individual variants rather than the undifferentiated ID.
  if (normalizedId === "gpt-5.6" && matches.length === 0) {
    return { reasoning: true, input: ["text", "image"], thinkingLevelMap: {} };
  }

  const mapCandidates = matches.filter((model) => (!api || model.api === api) && model.reasoning && model.thinkingLevelMap);
  const map = mapCandidates.length > 1 ? agreement(mapCandidates.map((model) => model.thinkingLevelMap!),
    (value) => JSON.stringify(Object.entries(value).sort())) : undefined;
  return {
    reasoning: agreement(matches.map((model) => model.reasoning), String),
    input: readModelInput(agreement(matches.map((model) => model.input), (value) => [...value].sort().join(","))),
    thinkingLevelMap: map ? { ...map } : undefined,
  };
}

export function modelCapabilitiesNeedCatalog(model: ModelLookup, upstream: ModelCapabilities): boolean {
  const builtin = builtinModelCapabilities(model);
  return (upstream.reasoning ?? builtin.reasoning) === undefined || (upstream.input ?? builtin.input) === undefined;
}

export async function loadOptionalModelCapabilityCatalog(): Promise<readonly ModelCatalogEntry[]> {
  return loadCatalog().catch(() => []);
}

export function resolveModelCapabilities(
  model: ModelLookup,
  upstream: ModelCapabilities = {},
  catalog: readonly ModelCatalogEntry[] = [],
): Required<Pick<ModelCapabilities, "reasoning" | "input">> & Pick<ModelCapabilities, "thinkingLevelMap"> {
  const builtin = builtinModelCapabilities(model);
  const recommended = catalog.length && modelCapabilitiesNeedCatalog(model, upstream)
    ? recommendModelCatalogPreset(catalog, model.id, model.provider, model.baseUrl).preset : undefined;
  const reasoning = upstream.reasoning ?? builtin.reasoning ?? recommended?.reasoning ?? true;
  const input = upstream.input ?? builtin.input ?? readModelInput(recommended?.input) ?? ["text", "image"];
  const preferredMap = upstream.thinkingLevelMap ?? builtin.thinkingLevelMap;
  return {
    reasoning,
    input: [...input],
    ...(reasoning && (!preferredMap || Object.keys(preferredMap).length)
      ? { thinkingLevelMap: { ...(preferredMap ?? AUTO_ONLY_THINKING_LEVEL_MAP) } } : {}),
  };
}
