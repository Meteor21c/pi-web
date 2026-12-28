import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const {
  getCommunityPluginCatalog,
  parsePiPackageCatalogHtml,
} = await createJiti(import.meta.url).import("./plugin-catalog-fetch.ts");

const card = ({ name, types, description = "A useful package", downloads = "1234", repo = "" }) => `
  <article data-package-card="true" data-package-name="${name}" data-package-types="${types}"
    data-package-downloads="${downloads}" data-package-date="1789419235440">
    <div class="packages-card-body">
      <p class="packages-desc">${description}</p>
      <div class="packages-meta"><span>author-name</span><span>1.2K/mo</span><span>1d ago</span></div>
      <div class="packages-links">
        <a href="https://www.npmjs.com/package/${name}">npm</a>
        ${repo ? `<a href="${repo}">repo</a>` : ""}
      </div>
    </div>
  </article>`;

const modernRow = ({
  name,
  kind,
  description = "A useful modern package",
  downloads = "12,345",
  author = "modern-author",
  version = "v1.2.3",
}) => `
  <li class="package_rows_row">
    <div class="package_rows_main">
      <div class="package_rows_line">
        <a href="/packages/${name}" class="package_rows_name">${name}</a>
      </div>
      <span class="package_bits_downloads" title="${downloads} downloads last month">
        <span aria-hidden="true">12.3K<span class="package_bits_period">/mo</span></span>
        <span class="package_bits_visuallyHidden">${downloads} downloads last month</span>
      </span>
      <p class="package_rows_description">${description}</p>
      <div class="package_rows_meta">
        <span class="package_bits_kind">${kind}</span>
        <span>${author}</span>
        <span>${version}</span>
        <span>2 wk. ago</span>
      </div>
    </div>
  </li>`;

const modernPage = (rowsHtml, countLabel = "3 packages") => `
  <div data-filter-region="discover">
    <a href="/packages/spotlight-only" class="packages_indexName">spotlight-only</a>
  </div>
  <p class="packages_count" data-filter-region="count">${countLabel}</p>
  <div data-filter-region="results">
    <ul class="package_rows_rows" id="package-list">${rowsHtml}</ul>
  </div>`;

test("parses the redesigned pi.dev package rows and ignores discover spotlight items", () => {
  const html = modernPage([
    modernRow({ name: "@scope/skill-kit", kind: "Skill", description: "Skill &amp; notes", downloads: "324,612", author: "alice" }),
    modernRow({ name: "prompt-kit", kind: "Prompt template", downloads: "206,766", author: "bob" }),
    modernRow({ name: "combo-tool", kind: "Extension · Skill · Prompt template", downloads: "3,014,605", author: "carol" }),
    modernRow({ name: "theme-pack", kind: "Theme" }),
    modernRow({ name: "mixed-theme", kind: "Extension · Theme" }),
    modernRow({ name: "generic-pkg", kind: "Package" }),
  ].join(""));

  const entries = parsePiPackageCatalogHtml(html);
  assert.deepEqual(entries.map(({ name, category, risk, author, downloadsMonthly }) => ({
    name, category, risk, author, downloadsMonthly,
  })), [
    { name: "@scope/skill-kit", category: "skill", risk: "low", author: "alice", downloadsMonthly: 324612 },
    { name: "prompt-kit", category: "prompt", risk: "low", author: "bob", downloadsMonthly: 206766 },
    { name: "combo-tool", category: "tool", risk: "review", author: "carol", downloadsMonthly: 3014605 },
  ]);
  assert.equal(entries[0].description.en, "Skill & notes");
  assert.equal(entries[0].packageUrl, "https://pi.dev/packages/%40scope/skill-kit");
});

test("parses the official Pi catalog cards and assigns risk from declared resources", () => {
  const entries = parsePiPackageCatalogHtml([
    card({ name: "skill-only", types: "skill", description: "Skill &amp; docs", repo: "https://github.com/example/skill-only" }),
    card({ name: "prompt-only", types: "prompt" }),
    card({ name: "mixed-tool", types: "extension skill" }),
  ].join(""));

  assert.deepEqual(entries.map(({ name, category, risk }) => ({ name, category, risk })), [
    { name: "skill-only", category: "skill", risk: "low" },
    { name: "prompt-only", category: "prompt", risk: "low" },
    { name: "mixed-tool", category: "tool", risk: "review" },
  ]);
  assert.equal(entries[0].description.en, "Skill & docs");
  assert.equal(entries[0].repositoryUrl, "https://github.com/example/skill-only");
  assert.equal(entries[0].downloadsMonthly, 1234);
});

test("omits themes and untyped npm packages from the Magent community", () => {
  const entries = parsePiPackageCatalogHtml([
    card({ name: "theme-only", types: "theme" }),
    card({ name: "mixed-theme", types: "extension theme" }),
    card({ name: "untyped", types: "" }),
  ].join(""));
  assert.deepEqual(entries, []);
});

test("treats an empty category as valid without failing the rest of the catalog", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.__magentPluginCatalogCache = undefined;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    const type = url.searchParams.get("type");
    if (type === "prompt") return new Response(modernPage("", "0 packages"), { status: 200 });
    if (type === "skill") return new Response(modernPage(modernRow({ name: "my-skill", kind: "Skill" }), "1 package"), { status: 200 });
    return new Response(modernPage(modernRow({ name: "my-ext", kind: "Extension" }), "1 package"), { status: 200 });
  };
  try {
    const result = await getCommunityPluginCatalog(true);
    assert.equal(result.source, "live");
    assert.equal(result.warning, undefined);
    assert.deepEqual(result.entries.map((e) => e.name), ["my-skill", "my-ext"]);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.__magentPluginCatalogCache = undefined;
  }
});

test("returns available categories with a non-blocking warning when one category fails", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.__magentPluginCatalogCache = undefined;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    const type = url.searchParams.get("type");
    if (type === "prompt") return new Response("Server error", { status: 503 });
    if (type === "skill") return new Response(modernPage(modernRow({ name: "good-skill", kind: "Skill" }), "1 package"), { status: 200 });
    return new Response(modernPage(modernRow({ name: "good-ext", kind: "Extension" }), "1 package"), { status: 200 });
  };
  try {
    const result = await getCommunityPluginCatalog(true);
    assert.equal(result.source, "live");
    assert.match(result.warning ?? "", /prompt/);
    assert.deepEqual(result.entries.map((e) => e.name), ["good-skill", "good-ext"]);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.__magentPluginCatalogCache = undefined;
  }
});

test("falls back to stale cache when markup breaks across all categories", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.__magentPluginCatalogCache = {
    entries: [{
      id: "cached-skill",
      source: "npm:cached-skill",
      name: "cached-skill",
      description: { en: "Cached", "zh-CN": "Cached", "zh-TW": "Cached" },
      category: "skill",
      risk: "low",
      packageUrl: "https://pi.dev/packages/cached-skill",
      capabilities: { en: ["Skill"], "zh-CN": ["技能"], "zh-TW": ["技能"] },
    }],
    fetchedAt: "2026-12-25T00:00:00.000Z",
    expiresAt: Date.now() - 1_000,
  };
  globalThis.fetch = async () => new Response("<html><body><p data-filter-region=\"count\">47 packages</p><div data-filter-region=\"results\">changed</div></body></html>", { status: 200 });
  try {
    const result = await getCommunityPluginCatalog(true);
    assert.equal(result.source, "cache");
    assert.equal(result.fetchedAt, "2026-12-25T00:00:00.000Z");
    assert.ok(result.warning);
    assert.deepEqual(result.entries.map((e) => e.name), ["cached-skill"]);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.__magentPluginCatalogCache = undefined;
  }
});

test("searches the full official catalog by q parameter and caches repeated queries", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.__magentPluginCatalogSearchCache = new Map();
  globalThis.fetch = async (input) => {
    requests.push(String(input));
    return new Response(modernPage(modernRow({ name: "outside-starter-catalog", kind: "Skill" }), "1 package"), { status: 200 });
  };
  try {
    const first = await getCommunityPluginCatalog(false, "outside starter");
    const second = await getCommunityPluginCatalog(false, "OUTSIDE STARTER");
    assert.equal(first.entries[0].name, "outside-starter-catalog");
    assert.equal(second.source, "cache");
    assert.equal(requests.length, 1);
    assert.match(requests[0], /q=outside\+starter/);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.__magentPluginCatalogSearchCache = undefined;
  }
});

test("bounds the server-side plugin search cache", async () => {
  const originalFetch = globalThis.fetch;
  const future = Date.now() + 60_000;
  globalThis.__magentPluginCatalogSearchCache = new Map(
    Array.from({ length: 100 }, (_, index) => [`old-${index}`, {
      entries: [],
      fetchedAt: new Date().toISOString(),
      expiresAt: future,
    }]),
  );
  globalThis.fetch = async () => new Response(card({ name: "new-result", types: "prompt" }), { status: 200 });
  try {
    await getCommunityPluginCatalog(false, "new query");
    assert.equal(globalThis.__magentPluginCatalogSearchCache.size, 100);
    assert.equal(globalThis.__magentPluginCatalogSearchCache.has("old-0"), false);
    assert.equal(globalThis.__magentPluginCatalogSearchCache.has("new query"), true);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.__magentPluginCatalogSearchCache = undefined;
  }
});
