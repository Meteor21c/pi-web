import { NextResponse } from "next/server";
import { METEORAGENT_USER_AGENT } from "@/lib/meteoragent-brand";
import { isRelayModelEndpoint } from "@/lib/relay-config";
import { resolveModelDiscoveryAuth } from "@/lib/model-discovery-auth";
import { buildModelsListUrl, parseDiscoveredModels } from "@/lib/model-discovery";
import { readRelayGroups } from "@/lib/relay-group-store";
import { loadOptionalModelCapabilityCatalog, modelCapabilitiesNeedCatalog, resolveModelCapabilities } from "@/lib/model-capability-catalog";

export const dynamic = "force-dynamic";

const DISCOVERY_TIMEOUT_MS = 20_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasHeader(headers: Headers, name: string): boolean {
  return headers.has(name);
}

function buildHeaders(api: string, apiKey: string | undefined, configured: Record<string, string>): Headers {
  const headers = new Headers(configured);
  if (!hasHeader(headers, "accept")) headers.set("Accept", "application/json");
  if (!apiKey) return headers;

  if (api === "anthropic-messages") {
    if (!hasHeader(headers, "x-api-key")) headers.set("x-api-key", apiKey);
    if (!hasHeader(headers, "anthropic-version")) headers.set("anthropic-version", "2023-06-01");
  } else if (api === "google-generative-ai") {
    if (!hasHeader(headers, "x-goog-api-key")) headers.set("x-goog-api-key", apiKey);
  } else if (!hasHeader(headers, "authorization")) {
    headers.set("Authorization", `Bearer ${apiKey}`);
  }
  return headers;
}

export async function POST(req: Request) {
  try {
    const body = await req.json() as { providerName?: unknown; provider?: unknown };
    const providerName = typeof body.providerName === "string" ? body.providerName.trim() : "";
    if (!providerName) return NextResponse.json({ error: "providerName is required" }, { status: 400 });
    if (!isRecord(body.provider)) return NextResponse.json({ error: "provider is required" }, { status: 400 });

    const relayGroup = readRelayGroups().find((group) => group.providerId === providerName);
    if (relayGroup && relayGroup.modelIds === undefined) {
      return NextResponse.json({
        error: "该分组还没有完成授权模型同步，请先同步当前账户分组。",
        code: "relay_sync_required",
      }, { status: 409 });
    }

    const baseUrl = typeof body.provider.baseUrl === "string" ? body.provider.baseUrl.trim() : "";
    if (!baseUrl) return NextResponse.json({ error: "Base URL is required" }, { status: 400 });
    const api = typeof body.provider.api === "string" && body.provider.api
      ? body.provider.api
      : "openai-completions";

    let endpoint: URL;
    try {
      endpoint = buildModelsListUrl(baseUrl, api);
    } catch {
      return NextResponse.json({ error: "Base URL is invalid" }, { status: 400 });
    }

    const auth = await resolveModelDiscoveryAuth(providerName, body.provider);
    if (typeof body.provider.apiKey === "string" && body.provider.apiKey.trim() && !auth.apiKey) {
      return NextResponse.json({ error: `No API key found for "${providerName}"` }, { status: 400 });
    }

    const headers = buildHeaders(api, auth.apiKey, auth.headers);
    if (isRelayModelEndpoint(providerName, baseUrl) && !headers.has("user-agent")) {
      headers.set("User-Agent", METEORAGENT_USER_AGENT);
    }
    const response = await fetch(endpoint, {
      cache: "no-store",
      headers,
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
    const responseText = await response.text();
    if (!response.ok) {
      return NextResponse.json({
        error: responseText.slice(0, 500) || `Upstream returned HTTP ${response.status}`,
        status: response.status,
      }, { status: 502 });
    }

    let payload: unknown;
    try {
      payload = JSON.parse(responseText);
    } catch {
      return NextResponse.json({ error: "Upstream model list was not valid JSON" }, { status: 502 });
    }
    let models = parseDiscoveredModels(payload);
    if (relayGroup) {
      const authorized = new Set(relayGroup.modelIds);
      models = models.filter((model) => authorized.has(model.id));
    }
    if (models.length === 0) {
      return NextResponse.json({
        error: relayGroup
          ? "当前 API Key 没有可导入的对话模型，请先同步分组。"
          : "No models found in the upstream response",
      }, { status: relayGroup ? 409 : 502 });
    }

    const lookup = (id: string) => ({ id, provider: providerName, baseUrl, api: relayGroup ? undefined : api });
    const catalog = models.some((model) => modelCapabilitiesNeedCatalog(lookup(model.id), model))
      ? await loadOptionalModelCapabilityCatalog() : [];
    return NextResponse.json({
      models: models.map((model) => ({ ...model, ...resolveModelCapabilities(lookup(model.id), model, catalog) })),
      endpoint: endpoint.toString(),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = error instanceof DOMException && error.name === "TimeoutError" ? 504 : 500;
    return NextResponse.json({ error: message }, { status });
  }
}
