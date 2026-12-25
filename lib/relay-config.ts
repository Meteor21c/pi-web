/**
 * meteor21c relay 模块 — 全局契约（provider id / 端点 / baseUrl 规则）
 *
 * 依据（2026-09-15 M0/M1 实测 + pi-ai 源码级确认）：
 * - openai-responses:  OpenAI SDK, baseURL 需带 /v1 → `${base}/v1`，SDK 拼 /responses
 * - anthropic-messages: Anthropic SDK, baseURL 用根域名，SDK 自拼 /v1/messages
 * - 余额/用量: GET /v1/usage（Bearer sk- key），双分组响应同构
 */

export const DEFAULT_RELAY_BASE_URL = "https://api.meteor21c.fun";
export const API_KEY_ENV = "METEOR21C_API_KEY";
export const RELAY_MODELS_ENDPOINT = "/v1/models";
export const RELAY_USAGE_ENDPOINT = "/v1/usage";

/** relay 系 provider 判定（固定 id + 每 key 的 meteor21c-k<keyId> 形式）。 */
export function isRelayProviderId(id: string): boolean {
  return id === "meteor21c" || /^meteor21c-(a[a-zA-Z0-9_-]+-k[a-zA-Z0-9_-]+|k(?:-k)?[a-zA-Z0-9_-]+|claude|openai)$/.test(id);
}

/** 中转站根域名（无尾斜杠）。METEOR21C_BASE_URL 可覆盖默认值。 */
export function getRelayBaseUrl(): string {
  return (process.env.METEOR21C_BASE_URL ?? DEFAULT_RELAY_BASE_URL).replace(/\/+$/, "");
}

/** Also recognize a manually named provider using the exact relay root or its /v1 endpoint. */
export function isRelayModelEndpoint(provider: string, baseUrl: string): boolean {
  if (isRelayProviderId(provider)) return true;
  const root = getRelayBaseUrl();
  const endpoint = baseUrl?.replace(/\/+$/, "");
  return Boolean(root) && (endpoint === root || endpoint === `${root}/v1`);
}

/** OpenAI Responses 通道 baseUrl（带 /v1，OpenAI SDK 拼 /responses）。 */
export function getRelayResponsesBaseUrl(base = getRelayBaseUrl()): string {
  return `${base}/v1`;
}

/**
 * The relay's GPT/Codex streams can occasionally emit malformed Responses
 * SSE: long output chunks can end with an unterminated field or an extra JSON
 * character. Keep this compatibility rule in one place for the stream repair
 * layer. The API check in the caller keeps this scoped to conversational
 * Responses models, not image endpoints.
 */
export function relayModelNeedsResponseRepair(modelId: string): boolean {
  return /^(?:gpt-|codex(?:-|$))/i.test(modelId.trim());
}
