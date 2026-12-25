"use client";

import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import { scrollParent } from "@/lib/scroll-parent";

/**
 * Keeps the sticky collapse header of a tall block at the same viewport Y
 * position when the user folds it after scrolling partway through its body.
 * Call `holdPlace()` in the click handler that toggles `expanded` to false.
 */
export function useFoldInPlace<T extends HTMLElement>(expanded: boolean): {
  ref: RefObject<T | null>;
  holdPlace: () => void;
} {
  const ref = useRef<T>(null);
  const fromTopRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    const fromTop = fromTopRef.current;
    fromTopRef.current = null;
    const control = ref.current;
    if (fromTop === null || !control) return;
    const container = scrollParent(control);
    if (container) {
      container.scrollTop += control.getBoundingClientRect().top - fromTop;
    }
  }, [expanded]);

  const holdPlace = useCallback(() => {
    fromTopRef.current = ref.current?.getBoundingClientRect().top ?? null;
  }, []);

  return { ref, holdPlace };
}
