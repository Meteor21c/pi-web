"use client";

import { createContext, useContext } from "react";

export interface WebCardHostContextValue {
  cards: ReadonlySet<string>;
  sessionId?: string;
  cwd?: string;
  claimedToolCallId: string | null;
  claimedRequestId: string | null;
  onAnswer: (requestId: string, value: unknown) => void;
  onFallBack: (requestId: string) => void;
}

const DEFAULT_CONTEXT: WebCardHostContextValue = {
  cards: new Set(),
  claimedToolCallId: null,
  claimedRequestId: null,
  onAnswer: () => {},
  onFallBack: () => {},
};

export const WebCardHostContext = createContext<WebCardHostContextValue>(DEFAULT_CONTEXT);

export function useWebCardHost(): WebCardHostContextValue {
  return useContext(WebCardHostContext);
}
