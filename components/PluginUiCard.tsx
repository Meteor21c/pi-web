"use client";

import { useCallback } from "react";
import { loadWebCardModule, WebCardFrame } from "./WebCardFrame";

export function PluginUiCard({
  sessionId,
  requestId,
  props,
  placement,
  onAnswer,
  onMessage,
  onFallBack,
  onFailed,
}: {
  sessionId: string;
  requestId: string;
  props?: unknown;
  placement: "float" | "panel";
  onAnswer: (requestId: string, value: unknown) => void;
  onMessage: (requestId: string, message: unknown) => void;
  onFallBack: (requestId: string) => void;
  onFailed: () => void;
}) {
  const loadModule = useCallback(
    () => loadWebCardModule({ session: sessionId, request: requestId }),
    [requestId, sessionId],
  );

  return (
    <div
      data-web-card-ui={placement}
      style={{
        position: "absolute",
        inset: placement === "panel" ? "12px 16px" : "auto 16px 12px 16px",
        zIndex: 35,
        borderRadius: 10,
        border: "1px solid var(--border)",
        background: "var(--bg-panel)",
        boxShadow: "0 12px 32px rgba(0, 0, 0, 0.28)",
        overflow: "hidden",
      }}
    >
      <WebCardFrame
        title={`extension-card:${requestId}`}
        loadModule={loadModule}
        props={props}
        requestId={requestId}
        fill={placement === "panel"}
        onAnswer={onAnswer}
        onMessage={onMessage}
        onFallBack={onFallBack}
        onFailed={onFailed}
      />
    </div>
  );
}
