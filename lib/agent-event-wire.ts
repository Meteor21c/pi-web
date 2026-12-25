import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";

export interface AgentEventLike {
  type: string;
  [key: string]: unknown;
}

type JsonMessageUpdateEvent = Extract<
  JsonAgentSessionEvent,
  { type: "message_update" }
>;

type JsonAssistantMessageEvent = JsonMessageUpdateEvent["assistantMessageEvent"];
type JsonToolCallStartEvent = Extract<JsonAssistantMessageEvent, { type: "toolcall_start" }>;
type JsonToolCallDeltaEvent = Extract<JsonAssistantMessageEvent, { type: "toolcall_delta" }>;

export type ClientAssistantMessageEvent =
  | Exclude<JsonAssistantMessageEvent, { type: "toolcall_start" | "toolcall_delta" }>
  | (JsonToolCallStartEvent & { id?: string; toolName?: string })
  | (JsonToolCallDeltaEvent & { id?: string; toolName?: string });

export type ClientMessageUpdateEvent = Omit<JsonMessageUpdateEvent, "assistantMessageEvent"> & {
  assistantMessageEvent: ClientAssistantMessageEvent;
  activityAt?: number;
};

const OMITTED_EVENT_TYPES = new Set([
  "turn_start",
  "turn_end",
]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolCallMetadata(
  event: Record<string, unknown>,
): { id: string; toolName: string } | null {
  if (
    (event.type !== "toolcall_start" && event.type !== "toolcall_delta")
    || !isObject(event.partial)
  ) return null;
  const content = event.partial.content;
  const contentIndex = event.contentIndex;
  if (!Array.isArray(content) || typeof contentIndex !== "number") return null;

  const block = content[contentIndex];
  if (!isObject(block) || block.type !== "toolCall") return null;
  const id = typeof block.id === "string"
    ? block.id
    : (typeof block.toolCallId === "string" ? block.toolCallId : null);
  const toolName = typeof block.name === "string"
    ? block.name
    : (typeof block.toolName === "string" ? block.toolName : null);
  return id !== null && toolName !== null ? { id, toolName } : null;
}

function stripBlockThinkingSignature(block: unknown): unknown {
  if (!isObject(block) || block.type !== "thinking" || !("thinkingSignature" in block)) return block;
  const copy = { ...block };
  delete copy.thinkingSignature;
  return copy;
}

/**
 * Remove provider-opaque `thinkingSignature` payloads from browser-bound
 * assistant messages. Signatures can be kilobytes per block and are only
 * needed by Pi's server-side provider replay, never by the UI.
 */
export function stripThinkingSignaturesFromMessage<T>(message: T): T {
  if (!isObject(message) || message.role !== "assistant" || !Array.isArray(message.content)) {
    return message;
  }
  let changed = false;
  const content = message.content.map((block) => {
    const cleaned = stripBlockThinkingSignature(block);
    if (cleaned !== block) changed = true;
    return cleaned;
  });
  return changed ? { ...message, content } as T : message;
}

/** Apply pi-web's event filters plus Pi 0.84's message_update projection. */
export function toClientAgentEvent(
  event: AgentEventLike,
): AgentEventLike | ClientMessageUpdateEvent | null {
  if (OMITTED_EVENT_TYPES.has(event.type)) return null;
  const activity = typeof event.activityAt === "number" ? { activityAt: event.activityAt } : {};

  if (event.type === "message_start" || event.type === "message_end") {
    const cleaned = stripThinkingSignaturesFromMessage(event.message);
    return cleaned === event.message ? event : { ...event, message: cleaned };
  }

  if (event.type === "message_update") {
    const assistantMessageEvent = event.assistantMessageEvent;
    if (
      typeof assistantMessageEvent !== "object"
      || assistantMessageEvent === null
      || Array.isArray(assistantMessageEvent)
    ) return null;

    if (!("partial" in assistantMessageEvent)) {
      const cleanedDelta = "thinkingSignature" in assistantMessageEvent
        ? (() => {
            const copy = { ...(assistantMessageEvent as Record<string, unknown>) };
            delete copy.thinkingSignature;
            return copy;
          })()
        : assistantMessageEvent;
      return {
        type: "message_update",
        ...activity,
        assistantMessageEvent: cleanedDelta,
      } as ClientMessageUpdateEvent;
    }

    const metadata = toolCallMetadata(assistantMessageEvent as Record<string, unknown>);
    const { partial: _partial, ...rawDeltaEvent } = assistantMessageEvent as Record<string, unknown>;
    void _partial;
    const deltaEvent = "thinkingSignature" in rawDeltaEvent
      ? (() => {
          const copy = { ...rawDeltaEvent };
          delete copy.thinkingSignature;
          return copy;
        })()
      : rawDeltaEvent;
    return {
      type: "message_update",
      ...activity,
      assistantMessageEvent: metadata ? { ...deltaEvent, ...metadata } : deltaEvent,
    } as ClientMessageUpdateEvent;
  }

  if (event.type === "tool_execution_update") {
    return {
      type: "tool_execution_update",
      ...activity,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      partialResult: event.partialResult,
    };
  }

  if (event.type === "agent_end") return { type: "agent_end" };
  return event;
}

export function isEventIncludedInSnapshot(
  event: AgentEventLike,
  snapshot: unknown,
): boolean {
  return snapshot !== undefined
    && (event.type === "message_start" || event.type === "message_update")
    && event.message === snapshot;
}
