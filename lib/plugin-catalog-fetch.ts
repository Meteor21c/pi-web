import type {
  CommunityPluginCategory,
  CommunityPluginCatalogResponse,
  CommunityPluginEntry,
  CommunityPluginLocale,
} from "./plugin-catalog";

const PI_CATALOG_ORIGIN = "https://pi.dev";
const CATALOG_TYPES = ["skill", "prompt", "extension"] as const;
const CATALOG_TTL_MS = 15 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;
const SEARCH_CACHE_MAX_ENTRIES = 100;

interface CatalogCache {
  entries: CommunityPluginEntry[];
  fetchedAt: string;
  expiresAt: number;
}

declare global {
  var __magentPluginCatalogCache: CatalogCache | undefined;
  var __magentPluginCatalogSearchCache: Map<string, CatalogCache> | undefined;
}

function decodeHtml(value: string): string {
  const named: Record<string, string> = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    nbsp: " ",
    quot: '"',
  };
  return value
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, body: string) => {
      if (body.startsWith("#x") || body.startsWith("#X")) {
        return String.fromCodePoint(Number.parseInt(body.slice(2), 16));
      }
      if (body.startsWith("#")) return String.fromCodePoint(Number.parseInt(body.slice(1), 10));
      return named[body.toLowerCase()] ?? entity;
    })
    .replace(/\s+/g, " ")
    .trim();
}

function attribute(tag: string, name: string): string | undefined {
  const match = tag.match(new RegExp(`\\b${name}="([^"]*)"`, "i"));
  return match ? decodeHtml(match[1]) : undefined;
}

function textFromClass(card: string, tag: string, className: string): string | undefined {
  const match = card.match(new RegExp(`<${tag}\\b[^>]*class="[^"]*\\b${className}\\b[^"]*"[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return match ? decodeHtml(match[1]) : undefined;
}

function localized(values: Record<CommunityPluginLocale, string>): Record<CommunityPluginLocale, string> {
  return values;
}

function capabilitiesFor(types: Set<string>, category: CommunityPluginCategory) {
  const executable = types.has("extension");
  const englishTypes = [...types].map((type) => type === "skill" ? "Skill" : type === "prompt" ? "Prompt" : "Extension");
  const simplifiedTypes = [...types].map((type) => type === "skill" ? "技能" : type === "prompt" ? "提示词" : "可执行扩展");
  const traditionalTypes = [...types].map((type) => type === "skill" ? "技能" : type === "prompt" ? "提示詞" : "可執行擴充");
  if (!englishTypes.length) englishTypes.push(category === "tool" ? "Extension" : category === "skill" ? "Skill" : "Prompt");
  return {
    en: executable ? englishTypes : [...englishTypes, "No executable extension declared"],
    "zh-CN": executable ? simplifiedTypes : [...simplifiedTypes, "未声明可执行扩展"],
    "zh-TW": executable ? traditionalTypes : [...traditionalTypes, "未宣告可執行擴充"],
  } satisfies Record<CommunityPluginLocale, string[]>;
}

function parseKindLabels(raw: string): Set<string> {
  const types = new Set<string>();
  for (const part of raw.split(/[·•,/|]+/)) {
    const label = part.trim().toLowerCase();
    if (!label) continue;
    if (label === "extension" || label === "extensions") types.add("extension");
    else if (label === "skill" || label === "skills") types.add("skill");
    else if (label === "prompt" || label === "prompts" || label === "prompt template" || label === "prompt templates") types.add("prompt");
    else if (label === "theme" || label === "themes") types.add("theme");
  }
  return types;
}

function categoryForTypes(types: Set<string>): CommunityPluginCategory | undefined {
  if (types.has("theme")) return undefined;
  if (types.has("extension")) return "tool";
  if (types.has("skill")) return "skill";
  if (types.has("prompt")) return "prompt";
  return undefined;
}

function buildCatalogEntry(options: {
  name: string;
  types: Set<string>;
  description: string;
  author?: string;
  repositoryUrl?: string;
  downloadsMonthly?: number;
  publishedAt?: string;
}): CommunityPluginEntry | undefined {
  const category = categoryForTypes(options.types);
  if (!category) return undefined;
  return {
    id: options.name,
    source: `npm:${options.name}`,
    name: options.name,
    description: localized({
      en: options.description,
      "zh-CN": options.description,
      "zh-TW": options.description,
    }),
    category,
    risk: category === "tool" ? "review" : "low",
    packageUrl: `${PI_CATALOG_ORIGIN}/packages/${options.name.split("/").map(encodeURIComponent).join("/")}`,
    repositoryUrl: options.repositoryUrl && /^https:\/\/github\.com\//i.test(options.repositoryUrl)
      ? decodeHtml(options.repositoryUrl)
      : undefined,
    capabilities: capabilitiesFor(options.types, category),
    author: options.author || undefined,
    downloadsMonthly: Number.isFinite(options.downloadsMonthly) ? options.downloadsMonthly : undefined,
    publishedAt: options.publishedAt,
    packageTypes: [...options.types],
  };
}

function extractResultsSection(html: string): string {
  const marker = /data-filter-region="results"/i.exec(html);
  if (!marker || marker.index === undefined) return html;
  return html.slice(marker.index);
}

function parseModernPiPackageRows(html: string): { entries: CommunityPluginEntry[]; rowCount: number } {
  const resultsHtml = extractResultsSection(html);
  const rows = resultsHtml.match(/<li\b[^>]*class="[^"]*\bpackage_rows_row\b[^"]*"[^>]*>[\s\S]*?<\/li>/gi) ?? [];
  const entries: CommunityPluginEntry[] = [];

  for (const row of rows) {
    const name = textFromClass(row, "a", "package_rows_name");
    if (!name) continue;

    const kindText = textFromClass(row, "span", "package_bits_kind") ?? "";
    const types = parseKindLabels(kindText);
    if (!types.size) continue;

    const description = textFromClass(row, "p", "package_rows_description") ?? "";
    const downloadsBlock = row.match(/<span\b[^>]*class="[^"]*\bpackage_bits_downloads\b[^"]*"[^>]*>[\s\S]*?<\/span>/i)?.[0] ?? "";
    const downloadsTitle = attribute(downloadsBlock, "title")
      ?? textFromClass(row, "span", "package_bits_visuallyHidden")
      ?? "";
    const downloadsMatch = downloadsTitle.match(/([\d,]+)\s+downloads/i);
    const downloadsMonthly = downloadsMatch ? Number.parseInt(downloadsMatch[1].replace(/,/g, ""), 10) : Number.NaN;

    const meta = row.match(/<div\b[^>]*class="[^"]*\bpackage_rows_meta\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? "";
    const author = [...meta.matchAll(/<span\b([^>]*)>([\s\S]*?)<\/span>/gi)]
      .filter((match) => !/\bpackage_bits_kind\b/i.test(match[1]))
      .map((match) => decodeHtml(match[2]))
      .find((value) => Boolean(value) && !/^v\d/i.test(value) && !/\bago$|^last\s+/i.test(value));

    const repositoryUrl = [...row.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)]
      .find((match) => /\brepo\b/i.test(decodeHtml(match[2])))?.[1];

    const entry = buildCatalogEntry({
      name,
      types,
      description,
      author,
      repositoryUrl,
      downloadsMonthly,
    });
    if (entry) entries.push(entry);
  }

  return { entries, rowCount: rows.length };
}

function parseLegacyPiPackageCards(html: string): { entries: CommunityPluginEntry[]; cardCount: number } {
  const entries: CommunityPluginEntry[] = [];
  const cards = html.match(/<article\b[^>]*data-package-card="true"[\s\S]*?<\/article>/gi) ?? [];

  for (const card of cards) {
    const openTag = card.match(/^<article\b[^>]*>/i)?.[0] ?? "";
    const name = attribute(openTag, "data-package-name");
    if (!name) continue;

    const types = new Set((attribute(openTag, "data-package-types") ?? "").split(/\s+/).filter(Boolean));
    const description = textFromClass(card, "p", "packages-desc") ?? "";
    const meta = card.match(/<div\b[^>]*class="[^"]*\bpackages-meta\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? "";
    const metaValues = [...meta.matchAll(/<span\b[^>]*>([\s\S]*?)<\/span>/gi)].map((match) => decodeHtml(match[1]));
    const repositoryUrl = [...card.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)]
      .find((match) => /\brepo\b/i.test(decodeHtml(match[2])))?.[1];
    const downloadsMonthly = Number.parseInt(attribute(openTag, "data-package-downloads") ?? "", 10);
    const publishedTimestamp = Number.parseInt(attribute(openTag, "data-package-date") ?? "", 10);

    const entry = buildCatalogEntry({
      name,
      types,
      description,
      author: metaValues[0],
      repositoryUrl,
      downloadsMonthly,
      publishedAt: Number.isFinite(publishedTimestamp) ? new Date(publishedTimestamp).toISOString() : undefined,
    });
    if (entry) entries.push(entry);
  }
  return { entries, cardCount: cards.length };
}

function hasRecognizableCatalogMarkup(html: string): boolean {
  return /data-filter-region="results"|id="package-list"|package_rows_row|data-package-card="true"/i.test(html);
}

function reportedPositiveCount(html: string): boolean {
  const countText = html.match(/data-filter-region="count"[^>]*>([\s\S]*?)<\/[^>]+>/i)?.[1];
  if (!countText) return false;
  const match = decodeHtml(countText).match(/([\d,]+)\s+package/i);
  if (!match) return false;
  return Number.parseInt(match[1].replace(/,/g, ""), 10) > 0;
}

export function parsePiPackageCatalogHtml(html: string): CommunityPluginEntry[] {
  const modern = parseModernPiPackageRows(html);
  if (modern.rowCount > 0) return modern.entries;
  return parseLegacyPiPackageCards(html).entries;
}

function mergeCatalogEntries(groups: CommunityPluginEntry[][]): CommunityPluginEntry[] {
  const merged = new Map<string, CommunityPluginEntry>();
  for (const group of groups) {
    for (const entry of group) {
      const current = merged.get(entry.source);
      if (!current || (entry.category === "tool" && current.category !== "tool")) merged.set(entry.source, entry);
    }
  }
  return [...merged.values()];
}

async function fetchCatalogType(type: (typeof CATALOG_TYPES)[number]): Promise<CommunityPluginEntry[]> {
  const url = new URL("/packages", PI_CATALOG_ORIGIN);
  url.searchParams.set("type", type);
  url.searchParams.set("sort", "downloads");
  const response = await fetch(url, {
    cache: "no-store",
    headers: { Accept: "text/html", "User-Agent": "Magent/1.0 (+https://api.meteor21c.fun)" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`插件社区返回 HTTP ${response.status}`);
  const html = await response.text();
  const modern = parseModernPiPackageRows(html);
  const legacy = modern.rowCount > 0 ? { entries: [], cardCount: 0 } : parseLegacyPiPackageCards(html);
  const entries = modern.rowCount > 0 ? modern.entries : legacy.entries;
  const matchedDomItems = modern.rowCount + legacy.cardCount;
  if (matchedDomItems === 0 && (!hasRecognizableCatalogMarkup(html) || reportedPositiveCount(html))) {
    throw new Error(`插件社区页面结构已变更，暂时无法解析 ${type} 分类`);
  }
  return entries;
}

async function fetchCatalogSearch(query: string): Promise<CommunityPluginEntry[]> {
  const url = new URL("/packages", PI_CATALOG_ORIGIN);
  url.searchParams.set("q", query);
  url.searchParams.set("sort", "downloads");
  const response = await fetch(url, {
    cache: "no-store",
    headers: { Accept: "text/html", "User-Agent": "Magent/1.0 (+https://api.meteor21c.fun)" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`插件社区搜索返回 HTTP ${response.status}`);
  return parsePiPackageCatalogHtml(await response.text());
}

function rememberSearch(
  cache: Map<string, CatalogCache>,
  key: string,
  value: CatalogCache,
  now: number,
): void {
  for (const [cachedKey, cached] of cache) {
    if (cached.expiresAt <= now) cache.delete(cachedKey);
  }
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > SEARCH_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export async function getCommunityPluginCatalog(
  forceRefresh = false,
  searchQuery = "",
): Promise<CommunityPluginCatalogResponse> {
  const now = Date.now();
  const query = searchQuery.trim().slice(0, 120);
  if (query) {
    const key = query.toLocaleLowerCase();
    const searchCache = globalThis.__magentPluginCatalogSearchCache
      ??= new Map<string, CatalogCache>();
    const cachedSearch = searchCache.get(key);
    if (!forceRefresh && cachedSearch && cachedSearch.expiresAt > now) {
      // Refresh insertion order so the fixed-size map behaves like an LRU.
      searchCache.delete(key);
      searchCache.set(key, cachedSearch);
      return { entries: cachedSearch.entries, fetchedAt: cachedSearch.fetchedAt, source: "cache" };
    }
    try {
      const entries = await fetchCatalogSearch(query);
      const fetchedAt = new Date().toISOString();
      rememberSearch(searchCache, key, { entries, fetchedAt, expiresAt: now + CATALOG_TTL_MS }, now);
      return { entries, fetchedAt, source: "live" };
    } catch (error) {
      if (cachedSearch) {
        return {
          entries: cachedSearch.entries,
          fetchedAt: cachedSearch.fetchedAt,
          source: "cache",
          warning: error instanceof Error ? error.message : String(error),
        };
      }
      throw error;
    }
  }

  const cached = globalThis.__magentPluginCatalogCache;
  if (!forceRefresh && cached && cached.expiresAt > now) {
    return { entries: cached.entries, fetchedAt: cached.fetchedAt, source: "cache" };
  }

  const results = await Promise.allSettled(CATALOG_TYPES.map((type) => fetchCatalogType(type)));
  const succeededGroups: CommunityPluginEntry[][] = [];
  const failedTypes: string[] = [];
  const failureReasons: string[] = [];

  results.forEach((result, index) => {
    const type = CATALOG_TYPES[index];
    if (result.status === "fulfilled") {
      succeededGroups.push(result.value);
    } else {
      failedTypes.push(type);
      failureReasons.push(result.reason instanceof Error ? result.reason.message : String(result.reason));
    }
  });

  if (succeededGroups.length === 0) {
    if (cached) {
      return {
        entries: cached.entries,
        fetchedAt: cached.fetchedAt,
        source: "cache",
        warning: failureReasons[0] ?? "插件社区目录暂时不可用",
      };
    }
    throw new Error(failureReasons[0] ?? "插件社区目录暂时不可用");
  }

  const entries = mergeCatalogEntries(succeededGroups);
  const fetchedAt = new Date().toISOString();
  if (failedTypes.length === 0) {
    globalThis.__magentPluginCatalogCache = { entries, fetchedAt, expiresAt: now + CATALOG_TTL_MS };
    return { entries, fetchedAt, source: "live" };
  }

  // Keep a partial snapshot only when no previous full catalog is cached,
  // and let it refresh sooner so recovered categories appear promptly.
  if (!cached) {
    globalThis.__magentPluginCatalogCache = { entries, fetchedAt, expiresAt: now + 60_000 };
  }
  return {
    entries,
    fetchedAt,
    source: "live",
    warning: `部分目录暂不可用（${failedTypes.join("、")}），已显示其余可用组件。`,
  };
}
