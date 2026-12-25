import type { InlineExtension } from "@earendil-works/pi-coding-agent";

/**
 * Side-chat tool execution policy (ADR 0007):
 * Keep the parent session's exact tool declarations in the request prefix so
 * side conversations hit the parent's prompt cache, while blocking disallowed
 * tools at execution time instead of unregistering them.
 */
export const SIDE_TOOL_POLICY_EXTENSION_NAME = "pi-web-side-tool-policy";

export function sideToolBlockReason(toolName: string, allowedDescription: string): string {
  return `"${toolName}" was blocked: ${allowedDescription}`;
}

/** Allow only `runnable` tools to execute while preserving all declared tool schemas. */
export function createSideChatToolPolicyExtension(runnable: readonly string[]): InlineExtension {
  const allowed = new Set(runnable);
  const runs = runnable.length > 0 ? `this side chat only runs ${runnable.join(", ")}.` : "this side chat runs no tools.";
  return {
    name: SIDE_TOOL_POLICY_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      pi.on("tool_call", (event) => {
        if (allowed.has(event.toolName)) return undefined;
        return { block: true, reason: sideToolBlockReason(event.toolName, runs) };
      });
    },
  };
}

/** Block specific tools (such as subagent delegation) at call time without mutating declared tool schemas. */
export function createSideBlockedToolsExtension(blocked: readonly string[]): InlineExtension {
  const blockedSet = new Set(blocked);
  return {
    name: SIDE_TOOL_POLICY_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      pi.on("tool_call", (event) => {
        if (!blockedSet.has(event.toolName)) return undefined;
        return {
          block: true,
          reason: sideToolBlockReason(event.toolName, "side questions cannot delegate or control subagents."),
        };
      });
    },
  };
}
