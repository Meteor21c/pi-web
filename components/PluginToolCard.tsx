"use client";

import { useCallback, useMemo } from "react";
import type { ToolCallContent, ToolResultMessage } from "@/lib/types";
import type { WebCardTool } from "@/lib/web-card-shell";
import { loadWebCardModule, WebCardFrame } from "./WebCardFrame";

export function PluginToolCard({
  block,
  result,
  sessionId,
  cwd,
  requestId,
  onAnswer,
  onFallBack,
  onFailed,
}: {
  block: ToolCallContent;
  result?: ToolResultMessage;
  sessionId?: string;
  cwd?: string;
  requestId: string | null;
  onAnswer: (requestId: string, value: unknown) => void;
  onFallBack: (requestId: string) => void;
  onFailed: () => void;
}) {
  const loadModule = useCallback(() => {
    const params: Record<string, string> = { tool: block.toolName };
    if (sessionId) params.session = sessionId;
    if (cwd) params.cwd = cwd;
    return loadWebCardModule(params);
  }, [block.toolName, cwd, sessionId]);

  const tool: WebCardTool = useMemo(() => ({
    toolCallId: block.toolCallId,
    name: block.toolName,
    args: block.input,
    status: !result ? "running" : result.isError ? "error" : "done",
    ...(result ? { result: { content: result.content, details: (result as { details?: unknown }).details } } : {}),
  }), [block.toolCallId, block.input, block.toolName, result]);

  return (
    <div
      className="chat-tool-call"
      data-web-card-tool={block.toolName}
      style={{
        borderRadius: 7,
        overflow: "clip",
        border: "1px solid var(--border)",
        background: "var(--bg-panel)",
      }}
    >
      <WebCardFrame
        title={block.toolName}
        loadModule={loadModule}
        tool={tool}
        requestId={requestId}
        onAnswer={onAnswer}
        onFallBack={onFallBack}
        onFailed={onFailed}
      />
    </div>
  );
}
