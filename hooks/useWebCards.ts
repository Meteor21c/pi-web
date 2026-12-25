"use client";

import { useCallback, useEffect, useState } from "react";

const EMPTY_SET: ReadonlySet<string> = new Set();

/**
 * Fetches the set of tool names that registered an ADR 0008 web card for the
 * active session (or recalled for its workspace folder).
 */
export function useWebCards(sessionId: string | null | undefined, cwd: string | null | undefined): {
  cards: ReadonlySet<string>;
  refresh: () => void;
} {
  const [cards, setCards] = useState<ReadonlySet<string>>(EMPTY_SET);
  const [tick, setTick] = useState(0);

  const refresh = useCallback(() => setTick((n) => n + 1), []);

  useEffect(() => {
    if (!sessionId && !cwd) {
      setCards(EMPTY_SET);
      return;
    }
    let cancelled = false;
    const params = new URLSearchParams();
    if (sessionId) params.set("session", sessionId);
    if (cwd) params.set("cwd", cwd);
    fetch(`/api/web-plugins?${params.toString()}`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() as Promise<{ cards?: string[] }> : null))
      .then((data) => {
        if (cancelled) return;
        const list = Array.isArray(data?.cards) ? data.cards.filter((name): name is string => typeof name === "string") : [];
        setCards(list.length > 0 ? new Set(list) : EMPTY_SET);
      })
      .catch(() => {
        if (!cancelled) setCards(EMPTY_SET);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, cwd, tick]);

  return { cards, refresh };
}
