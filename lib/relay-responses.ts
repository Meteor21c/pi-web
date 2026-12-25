import type { InlineExtension, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Api, ClientIdentity, FetchFunction, Model } from "@earendil-works/pi-ai";
import { isRelayModelEndpoint, isRelayProviderId, relayModelNeedsResponseRepair } from "./relay-config";
import { METEORAGENT_USER_AGENT } from "./meteoragent-brand";
import { withProviderDefaultThinking } from "./model-auto-reasoning";
import { canonicalAnthropicModel, canonicalModelOutputTokenLimit } from "./model-capability-catalog";
import { readConfiguredModel } from "./models-config-store";
import { applyRelayOutputPolicy, readRelayOutputPreferences } from "./relay-output-policy";

const RECOVERABLE_DELTA_EVENTS = new Set([
  "response.output_text.delta",
  "response.refusal.delta",
  "response.reasoning_summary_text.delta",
  "response.reasoning_text.delta",
  "response.function_call_arguments.delta",
  "response.custom_tool_call_input.delta",
]);

// The relay has also been observed to truncate the final string-bearing event
// for a tool call. Recovering these events is safe because pi-ai still owns
// the actual tool-call state machine; we only provide the fields it needs to
// finish the current item.
const RECOVERABLE_STRING_EVENTS = new Map([
  ["response.function_call_arguments.done", "arguments"],
  ["response.custom_tool_call_input.done", "input"],
  ["response.output_text.done", "text"],
  ["response.refusal.done", "refusal"],
  ["response.reasoning_summary_text.done", "text"],
  ["response.reasoning_text.done", "text"],
]);

const installedRuntimes = new WeakSet<object>();
const summarySignals = new WeakSet<AbortSignal>();

/** Pi forwards the same operation signal to the summary request and its retries. */
export function createRelaySummaryPolicyExtension(): InlineExtension {
  return {
    name: "meteoragent-summary-policy",
    hidden: true,
    factory(runtime) {
      runtime.on("session_before_compact", ({ signal }) => {
        summarySignals.add(signal);
      });
      runtime.on("session_before_tree", ({ signal, preparation }) => {
        if (preparation.userWantsSummary) summarySignals.add(signal);
      });
    },
  };
}

/** Repair the string portion of a JSON field, including an unterminated tail. */
function repairJsonStringFragment(encoded: string): string | undefined {
  let repaired = "";
  let escaped = false;
  for (let index = 0; index < encoded.length; index += 1) {
    const character = encoded[index];
    if (escaped) {
      escaped = false;
      if (character === "u") {
        const digits = encoded.slice(index + 1, index + 5);
        if (/^[0-9a-fA-F]{4}$/.test(digits)) {
          repaired += `\\u${digits}`;
          index += 4;
          continue;
        }
        repaired += "\\\\";
        continue;
      }
      if (/["\\/bfnrt]/.test(character)) {
        repaired += `\\${character}`;
      } else {
        repaired += `\\\\${character}`;
      }
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && codePoint < 0x20) {
      const escapes: Record<string, string> = { "\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t" };
      repaired += escapes[character] ?? `\\u${codePoint.toString(16).padStart(4, "0")}`;
    } else {
      repaired += character;
    }
  }
  if (escaped) repaired += "\\\\";

  try {
    return JSON.parse(`"${repaired}"`) as string;
  } catch {
    return undefined;
  }
}

function readJsonStringField(source: string, field: string, allowPartial = false): { value: string; complete: boolean } | undefined {
  const fieldPattern = new RegExp(`"${escapeRegExp(field)}"\\s*:\\s*"`);
  const match = fieldPattern.exec(source);
  if (!match) return undefined;

  const start = match.index + match[0].length;
  let escaped = false;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (character !== '"') continue;
    const encoded = source.slice(start, index);
    const value = repairJsonStringFragment(encoded);
    return value === undefined ? undefined : { value, complete: true };
  }
  if (!allowPartial) return undefined;
  const value = repairJsonStringFragment(source.slice(start));
  return value === undefined ? undefined : { value, complete: false };
}

function readJsonNumberField(source: string, field: string): number | undefined {
  const pattern = new RegExp(`"${escapeRegExp(field)}"\\s*:\\s*(-?\\d+(?:\\.\\d+)?)`);
  const match = pattern.exec(source);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\[\]\\]/g, "\\$&");
}

/**
 * Recover only the fields needed by pi-ai's Responses event reducer. A
 * terminal response event is intentionally not fabricated; a missing terminal
 * response must still surface as an incomplete stream instead of silently
 * claiming success. String-bearing content/tool events can be recovered when
 * their useful value is present but the relay cut off the JSON envelope.
 */
export function recoverMalformedResponseEvent(source: string): Record<string, unknown> | undefined {
  const typeField = readJsonStringField(source, "type", true);
  const type = typeField?.value;
  if (!type) return undefined;

  const stringField = RECOVERABLE_DELTA_EVENTS.has(type)
    ? "delta"
    : RECOVERABLE_STRING_EVENTS.get(type);
  if (!stringField) return undefined;
  const valueField = readJsonStringField(source, stringField, true);
  if (valueField === undefined) return undefined;

  const recovered: Record<string, unknown> = { type, [stringField]: valueField.value };
  for (const field of ["output_index", "content_index", "sequence_number"]) {
    const value = readJsonNumberField(source, field);
    if (value !== undefined) recovered[field] = value;
  }
  for (const field of ["item_id", "call_id", "id"]) {
    const value = readJsonStringField(source, field);
    if (value !== undefined) recovered[field] = value.value;
  }
  return recovered;
}

/**
 * Parse the first complete JSON object in a frame. Some relay responses have
 * appended a second fragment after a valid event, which otherwise produces
 * `Unexpected non-whitespace character after JSON` in the OpenAI SDK.
 */
function readJsonObjectPrefix(source: string): Record<string, unknown> | undefined {
  const start = source.search(/\S/);
  if (start === -1 || source[start] !== "{") return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth !== 0) continue;
      try {
        const parsed = JSON.parse(source.slice(start, index + 1)) as unknown;
        return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? parsed as Record<string, unknown>
          : undefined;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function repairSseFrame(frame: string): string {
  const lines = frame.split(/\r?\n/);
  const dataIndexes: number[] = [];
  const dataParts: string[] = [];
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith("data:")) continue;
    dataIndexes.push(index);
    dataParts.push(line.slice(5).trimStart());
  }

  // A valid SSE message is dispatched only when it contains at least one
  // `data:` field. The relay occasionally emits a cut-off event-only frame
  // such as `event: response.o:`. OpenAI's SDK still attempts to parse that
  // frame as an empty JSON payload and throws `Unexpected end of JSON input`,
  // aborting the otherwise healthy stream. Comments/keepalives and malformed
  // event-only frames carry no response payload, so dropping them is safe.
  if (dataIndexes.length === 0) return "";
  const data = dataParts.join("\n");
  if (data === "[DONE]") return `${frame}\n\n`;

  try {
    JSON.parse(data);
    return `${frame}\n\n`;
  } catch {
    const prefix = readJsonObjectPrefix(data);
    if (typeof prefix?.type === "string" && prefix.type.startsWith("response.")) {
      const firstDataIndex = dataIndexes[0];
      const rewritten = lines.filter((_, index) => !dataIndexes.includes(index));
      rewritten.splice(firstDataIndex, 0, `data: ${JSON.stringify(prefix)}`);
      return `${rewritten.join("\n")}\n\n`;
    }
    const recovered = recoverMalformedResponseEvent(data);
    if (!recovered) return "";
    const firstDataIndex = dataIndexes[0];
    const rewritten = lines.filter((_, index) => !dataIndexes.includes(index));
    rewritten.splice(firstDataIndex, 0, `data: ${JSON.stringify(recovered)}`);
    return `${rewritten.join("\n")}\n\n`;
  }
}

function createRepairingSseBody(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  let finished = false;

  const flushFrames = (controller: ReadableStreamDefaultController<Uint8Array>, flushAll = false): number => {
    let emitted = 0;
    while (true) {
      const separator = /\r?\n\r?\n/.exec(pending);
      if (!separator) break;
      const frame = pending.slice(0, separator.index);
      pending = pending.slice(separator.index + separator[0].length);
      const repaired = repairSseFrame(frame);
      if (repaired) {
        controller.enqueue(encoder.encode(repaired));
        emitted += 1;
      }
    }
    if (flushAll && pending.length > 0) {
      const repaired = repairSseFrame(pending);
      pending = "";
      if (repaired) {
        controller.enqueue(encoder.encode(repaired));
        emitted += 1;
      }
    }
    return emitted;
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished) return;
      try {
        // A frame may span many network chunks. Keep reading within one pull
        // until we can enqueue something; otherwise the Web Streams backpressure
        // algorithm has no reason to invoke pull() again for a still-pending read.
        while (!finished) {
          const { done, value } = await reader.read();
          if (done) {
            pending += decoder.decode();
            flushFrames(controller, true);
            finished = true;
            controller.close();
            return;
          }
          pending += decoder.decode(value, { stream: true });
          if (flushFrames(controller) > 0) return;
        }
      } catch (error) {
        finished = true;
        controller.error(error);
      }
    },
    async cancel(reason) {
      finished = true;
      await reader.cancel(reason);
    },
  });
}

function responseIsSse(response: Response): boolean {
  return response.headers.get("content-type")?.toLowerCase().includes("text/event-stream") === true;
}

/**
 * Wrap a fetch implementation for the relay's known malformed Responses SSE.
 * Non-SSE responses and every other provider are returned byte-for-byte.
 */
export function createRelayResponsesFetch(fetchImpl: FetchFunction = globalThis.fetch): FetchFunction {
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    if (!response.body || !responseIsSse(response)) return response;
    return new Response(createRepairingSseBody(response.body), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

function needsRepair(model: Model<Api>): boolean {
  return isRelayProviderId(model.provider)
    && model.api === "openai-responses"
    && relayModelNeedsResponseRepair(model.id);
}

/** Correct legacy request metadata without modifying the stored model or the user's effort. */
function withRelayAnthropicThinking<M extends Model<Api>>(model: M): M {
  if (model.api !== "anthropic-messages") return model;
  const native = canonicalAnthropicModel(model.id);
  if (!native?.compat?.forceAdaptiveThinking) return model;
  const compat = (model as Model<"anthropic-messages">).compat;
  // Fable and other always-on models reject both legacy budgets and an
  // explicit "disabled". In Pi, off:null makes a no-effort request omit thinking.
  const alwaysOn = native.thinkingLevelMap?.off === null;
  if (!alwaysOn && compat?.forceAdaptiveThinking !== undefined) return model;
  if (compat?.forceAdaptiveThinking && model.thinkingLevelMap?.off === null) return model;
  return {
    ...model,
    compat: { ...compat, forceAdaptiveThinking: true },
    ...(alwaysOn ? { thinkingLevelMap: { ...model.thinkingLevelMap, off: null } } : {}),
  };
}

/** Shared by chat, summaries, child sessions and the standalone connection test. */
export function prepareRelayModelRequest<M extends Model<Api>, T extends { fetch?: FetchFunction; identity?: ClientIdentity }>(
  model: M, options: T | undefined,
): { model: M; options: T | undefined } {
  if (!isRelayModelEndpoint(model.provider, model.baseUrl)) return { model, options };
  return {
    model: withRelayAnthropicThinking(model),
    options: {
      ...options,
      // Use the SDK's default header layer. Explicit user headers still win.
      identity: { ...options?.identity, userAgent: { custom: METEORAGENT_USER_AGENT } },
      ...(needsRepair(model) ? { fetch: createRelayResponsesFetch(options?.fetch) } : {}),
    } as T,
  };
}

function relayOutputPreferencesForModel(model: Model<Api>) {
  // Pi projects known schema fields into Model; read app-specific preferences
  // from this exact provider and model instead of relying on preserved fields.
  const preferences = readRelayOutputPreferences(readConfiguredModel(model.provider, model.id));
  if (preferences.meteorAgentMaxOutputTokensLimit === undefined) {
    // Legacy files have no source marker; use an available builtin model
    // ceiling even before the user saves or re-synchronizes their group.
    preferences.meteorAgentMaxOutputTokensLimit = canonicalModelOutputTokenLimit(model.id, model.api);
  }
  return preferences;
}

/**
 * Install relay request/response compatibility at the ModelRuntime boundary.
 * AgentSession and completeSimple use streamSimple; stream covers lower-level
 * SDK callers.
 */
export function installRelayResponseRepair(modelRuntime: ModelRuntime): void {
  if (installedRuntimes.has(modelRuntime)) return;
  installedRuntimes.add(modelRuntime);

  const originalStreamSimple = modelRuntime.streamSimple.bind(modelRuntime);
  modelRuntime.streamSimple = ((model, context, options) => {
    const isSummary = options?.signal !== undefined && summarySignals.has(options.signal);
    const output = applyRelayOutputPolicy(model, withProviderDefaultThinking(model, options), relayOutputPreferencesForModel, isSummary);
    const request = prepareRelayModelRequest(output.model, output.options);
    return originalStreamSimple(request.model, context, request.options);
  }) as ModelRuntime["streamSimple"];

  const originalStream = modelRuntime.stream.bind(modelRuntime);
  modelRuntime.stream = ((model, context, options) => {
    const output = applyRelayOutputPolicy(model, withProviderDefaultThinking(model, options), relayOutputPreferencesForModel);
    const request = prepareRelayModelRequest(output.model, output.options);
    return originalStream(request.model, context, request.options);
  }) as ModelRuntime["stream"];
}
