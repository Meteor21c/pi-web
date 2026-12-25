"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import {
  parseWebCardFrameMessage,
  WEB_CARD_MAX_HEIGHT,
  WEB_CARD_READY_TIMEOUT_MS,
  WEB_CARD_THEME_VARIABLES,
  webCardShellHtml,
  type WebCardHostMessage,
  type WebCardSnapshot,
} from "@/lib/web-card-shell";

const moduleRequests = new Map<string, Promise<string>>();

export function loadWebCardModule(params: Record<string, string>): Promise<string> {
  const search = new URLSearchParams(params);
  const key = search.toString();
  let request = moduleRequests.get(key);
  if (!request) {
    request = fetch(`/api/web-plugins?${search.toString()}`, { cache: "no-store" }).then(async (response) => {
      if (!response.ok) throw new Error(`Card module: HTTP ${response.status}`);
      return response.text();
    });
    request.then(
      () => setTimeout(() => moduleRequests.delete(key), 2000),
      () => moduleRequests.delete(key),
    );
    moduleRequests.set(key, request);
  }
  return request;
}

function readTheme(): { theme: Record<string, string>; colorScheme: "light" | "dark" } {
  if (typeof window === "undefined") return { theme: {}, colorScheme: "light" };
  const style = getComputedStyle(document.documentElement);
  const theme: Record<string, string> = {};
  for (const name of WEB_CARD_THEME_VARIABLES) {
    const value = style.getPropertyValue(name).trim();
    if (value) theme[name] = value;
  }
  const colorScheme = style.colorScheme.includes("dark") ? "dark" : "light";
  return { theme, colorScheme };
}

function useAppTheme() {
  const [theme, setTheme] = useState(readTheme);
  useEffect(() => {
    const refresh = () => setTheme((previous) => {
      const next = readTheme();
      return JSON.stringify(next) === JSON.stringify(previous) ? previous : next;
    });
    const observer = new MutationObserver(refresh);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class", "style"] });
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", refresh);
    return () => {
      observer.disconnect();
      media.removeEventListener("change", refresh);
    };
  }, []);
  return theme;
}

export function WebCardFrame({
  title,
  loadModule,
  tool,
  props,
  requestId,
  fill = false,
  onAnswer,
  onMessage,
  onFallBack,
  onFailed,
}: {
  title: string;
  loadModule: () => Promise<string>;
  tool?: WebCardSnapshot["tool"];
  props?: unknown;
  requestId: string | null;
  fill?: boolean;
  onAnswer: (requestId: string, value: unknown) => void;
  onMessage?: (requestId: string, message: unknown) => void;
  onFallBack: (requestId: string) => void;
  onFailed: () => void;
}) {
  const { locale } = useI18n();
  const appTheme = useAppTheme();
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [height, setHeight] = useState(0);
  const [frameLoaded, setFrameLoaded] = useState(false);
  const failedRef = useRef(false);
  const initSentRef = useRef(false);
  const shell = useMemo(() => webCardShellHtml({ fill }), [fill]);

  const snapshot: WebCardSnapshot = useMemo(() => ({
    ...(tool ? { tool } : {}),
    ...(props !== undefined ? { props } : {}),
    theme: appTheme.theme,
    colorScheme: appTheme.colorScheme,
    locale,
    waiting: requestId !== null,
  }), [tool, props, appTheme, locale, requestId]);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const requestIdRef = useRef(requestId);
  requestIdRef.current = requestId;

  const fail = useCallback((reason: string) => {
    if (failedRef.current) return;
    failedRef.current = true;
    console.warn(`[meteoragent] web card ${title} failed: ${reason}`);
    if (requestIdRef.current) onFallBack(requestIdRef.current);
    onFailed();
  }, [onFailed, onFallBack, title]);

  useEffect(() => {
    let cancelled = false;
    loadModule().then(
      (text) => { if (!cancelled) setCode(text); },
      (error: unknown) => { if (!cancelled) fail(error instanceof Error ? error.message : String(error)); },
    );
    return () => { cancelled = true; };
  }, [fail, loadModule]);

  const post = useCallback((message: WebCardHostMessage) => {
    frameRef.current?.contentWindow?.postMessage(message, "*");
  }, []);

  useEffect(() => {
    if (code === null || !frameLoaded || initSentRef.current) return;
    initSentRef.current = true;
    post({ type: "pi-web-card:init", code, card: snapshotRef.current });
  }, [code, frameLoaded, post]);

  useEffect(() => {
    if (ready || code === null) return;
    const timer = window.setTimeout(() => fail("did not start in time"), WEB_CARD_READY_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [code, fail, ready]);

  useEffect(() => {
    const onFrameMessage = (event: MessageEvent) => {
      if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
      const message = parseWebCardFrameMessage(event.data);
      if (!message) return;
      switch (message.type) {
        case "pi-web-card:ready":
          setReady(true);
          break;
        case "pi-web-card:error":
          fail(message.message);
          break;
        case "pi-web-card:resize":
          setHeight(Math.min(message.height, WEB_CARD_MAX_HEIGHT));
          break;
        case "pi-web-card:answer": {
          const id = requestIdRef.current;
          if (id) onAnswer(id, message.cancelled ? undefined : message.value);
          break;
        }
        case "pi-web-card:message": {
          const id = requestIdRef.current;
          if (id) onMessage?.(id, message.message);
          break;
        }
      }
    };
    window.addEventListener("message", onFrameMessage);
    return () => window.removeEventListener("message", onFrameMessage);
  }, [fail, onAnswer, onMessage]);

  useEffect(() => {
    if (ready) post({ type: "pi-web-card:update", card: snapshot });
  }, [post, ready, snapshot]);

  useEffect(() => {
    if (ready && requestId) frameRef.current?.focus();
  }, [ready, requestId]);

  return (
    <iframe
      ref={frameRef}
      title={title}
      srcDoc={shell}
      sandbox="allow-scripts"
      onLoad={() => setFrameLoaded(true)}
      data-web-card={title}
      style={{
        display: "block",
        width: "100%",
        height: ready ? (fill ? "100%" : height) : 0,
        border: "none",
        background: "transparent",
        colorScheme: appTheme.colorScheme,
      }}
    />
  );
}
