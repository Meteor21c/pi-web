"use client";

import { useMemo, useState } from "react";
import type { Options } from "react-markdown";
import { rehypeRawHtml } from "@/lib/markdown";

/**
 * Wraps `rehypePlugins` so a Markdown component re-renders once the on-demand
 * HTML parser (`rehype-raw`) finishes loading for a message that contains raw
 * HTML. Ordinary Markdown without raw HTML skips loading `parse5` entirely.
 */
export function useLazyMarkdownPlugins(plugins: Options["rehypePlugins"]): Options["rehypePlugins"] {
  const [loads, setLoads] = useState(0);
  return useMemo(() => {
    const options = { onLoaded: () => setLoads(loads + 1) };
    return plugins?.map((plugin) => (plugin === rehypeRawHtml ? [rehypeRawHtml, options] : plugin));
  }, [loads, plugins]);
}
