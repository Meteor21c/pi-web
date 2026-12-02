"use client";

import { useSyncExternalStore } from "react";
import type {} from "@/lib/desktop-bridge";

const subscribe = () => () => {};

export function useDesktopSideQuestions(): boolean {
  return useSyncExternalStore(subscribe, () => Boolean(window.piDesktop?.selectDirectory), () => false);
}
