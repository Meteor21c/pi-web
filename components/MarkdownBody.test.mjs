import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { MarkdownBody } = await jiti.import("./MarkdownBody.tsx");
const { normalizeDisplayMath } = await jiti.import("../lib/markdown.ts");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

function renderMarkdown(markdown, props = {}) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(MarkdownBody, {
        cwd: "/home/me/project",
        onOpenFile() {},
        ...props,
      }, markdown),
    ),
  );
}

test("opens non-file markdown links in a safe new tab", () => {
  const html = renderMarkdown("[docs](https://example.com/docs)");

  assert.match(
    html,
    /<a (?=[^>]*href="https:\/\/example\.com\/docs")(?=[^>]*target="_blank")(?=[^>]*rel="noopener noreferrer")[^>]*>docs<\/a>/,
  );
  assert.doesNotMatch(html, /\snode=/);
});

test("keeps local file markdown links in the app", () => {
  const relativeHtml = renderMarkdown("[file](components/MarkdownBody.tsx)");
  const fileUrlHtml = renderMarkdown("[report](file:///home/me/project/report.html)");

  assert.match(relativeHtml, /<a href="components\/MarkdownBody\.tsx">file<\/a>/);
  assert.doesNotMatch(relativeHtml, /target=|rel=|\snode=/);
  assert.match(fileUrlHtml, /<a href="file:\/\/\/home\/me\/project\/report\.html">report<\/a>/);
  assert.doesNotMatch(fileUrlHtml, /target=|rel=|\snode=/);
});

test("a linked code filename uses the explicit path without a nested file button", () => {
  const html = renderMarkdown("[`Installer.dmg`](/home/me/project/release/Installer.dmg)");

  assert.match(html, /<a href="\/home\/me\/project\/release\/Installer\.dmg"><code class="markdown-inline-code">Installer\.dmg<\/code><\/a>/);
  assert.doesNotMatch(html, /<button|markdown-file-reference/);
});

test("turns inline local paths into clickable in-app file references", () => {
  const html = renderMarkdown("生成完成：`/home/me/project/output.png`");
  assert.match(html, /class="markdown-file-reference"/);
  assert.match(html, /aria-label="Open in Magent: \/home\/me\/project\/output\.png"/);
  assert.match(html, /<code class="markdown-inline-code">\/home\/me\/project\/output\.png<\/code>/);
  assert.doesNotMatch(html, /node="\[object Object\]"/);
});

test("does not turn shell commands or external URLs in code spans into file actions", () => {
  const html = renderMarkdown("`rm database.db` and `https://example.com/file.pdf`");
  assert.doesNotMatch(html, /markdown-file-reference/);
  assert.match(html, /rm database\.db/);
  assert.match(html, /https:\/\/example\.com\/file\.pdf/);
});

test("opens HTTP URLs in inline code as safe external links", () => {
  const html = renderMarkdown("查看 `https://example.com/docs` 或 `www.example.com/help`");

  assert.match(html, /class="markdown-inline-link-code"/);
  assert.match(html, /href="https:\/\/example\.com\/docs"/);
  assert.match(html, /href="https:\/\/www\.example\.com\/help"/);
  assert.match(html, /target="_blank"/);
  assert.match(html, /rel="noopener noreferrer"/);
  assert.doesNotMatch(html, /markdown-file-reference"/);
});

test("wraps remote markdown images in the same click-to-preview affordance", () => {
  const html = renderMarkdown("![generated](https://example.com/generated.webp)");
  assert.match(html, /aria-label="Preview image"/);
  assert.match(html, /src="https:\/\/example\.com\/generated\.webp"/);
  assert.match(html, /max-width:min\(100%, 420px\)/);
});

test("resolves local Markdown image URLs through the in-app file API", () => {
  const html = renderMarkdown("![local](file:///home/me/project/output.png)");

  assert.match(html, /aria-label="Preview image"/);
  assert.match(html, /src="\/api\/files\/home\/me\/project\/output\.png\?type=read"/);
});

test("keeps file URLs inert without an in-app file handler", () => {
  const html = renderMarkdown("[report](file:///home/me/project/report.html)", { onOpenFile: undefined });

  assert.match(html, /<a href="" target="_blank" rel="noopener noreferrer">report<\/a>/);
});

test("keeps single-tilde CJK numeric ranges literal instead of striking them", () => {
  const html = renderMarkdown("5~7U 保证金 × 100~200倍杠杆");

  assert.doesNotMatch(html, /<del>/);
  assert.match(html, /5~7U/);
  assert.match(html, /100~200倍/);
});

test("still renders double-tilde strikethrough", () => {
  const html = renderMarkdown("~~gone~~");

  assert.match(html, /<del>gone<\/del>/);
});

test("renders backslash-escaped backticks inside inline code", () => {
  const html = renderMarkdown("`AudioManager\\`1.cs`");

  assert.match(html, /<code[^>]*>AudioManager`1\.cs<\/code>/);
  assert.doesNotMatch(html, /<\/code>1\.cs`/);
});

test("renders LaTeX parenthesis delimiters as inline math", () => {
  const html = renderMarkdown(String.raw`射线为 \(r_c = K^{-1}p\)。`);

  assert.match(html, /class="katex"/);
  assert.match(html, /r_c/);
});

test("renders paired LaTeX bracket delimiters as display math", () => {
  const html = renderMarkdown(String.raw`\[
P(\lambda)=o_b+\lambda r_b
\]`);
  const oneLineHtml = renderMarkdown(String.raw`\[P(\lambda)=o_b+\lambda r_b\]`);

  assert.match(html, /class="katex-display"/);
  assert.match(html, /lambda/);
  assert.match(oneLineHtml, /class="katex-display"/);
});

test("renders model-emitted bracket-only formula lines as display math", () => {
  const html = renderMarkdown(String.raw`平均一致性：

[ C(x) = \frac{2}{T(T-1)} \sum_{i<j} S(\hat{y}^{(i)}, \hat{y}^{(j)}) ]`);

  assert.match(html, /class="katex-display"/);
  assert.match(html, /\\sum/);
});

test("leaves an unmatched LaTeX bracket delimiter unchanged", () => {
  const markdown = String.raw`before
\[
x + y
after`;

  assert.equal(normalizeDisplayMath(markdown), markdown);
});

test("does not normalize LaTeX delimiters inside Markdown code", () => {
  const markdown = "    \\(indented\\)\n\n`code\n\\(inline\\)`\n\n```text\n\\[\nfenced\n\\]\n```";

  assert.equal(normalizeDisplayMath(markdown), markdown);
});

test("does not normalize LaTeX delimiters inside raw HTML code", () => {
  const markdown = "<code>\\(inline\\)</code>\n\n<pre>\n\\(block\\)\n</pre>";

  assert.equal(normalizeDisplayMath(markdown), markdown);
});

test("does not normalize escaped delimiters or link destinations", () => {
  const escaped = String.raw`Literal: \\(x+y\\).`;
  const link = String.raw`[docs](https://example.com/\(manual\))`;

  assert.equal(normalizeDisplayMath(escaped), escaped);
  assert.equal(normalizeDisplayMath(link), link);
});

test("previews completed Mermaid diagrams by default", () => {
  const html = renderMarkdown("```mermaid\ngraph TD\n  A --> B\n```");

  assert.match(html, /mermaid-block-loading/);
  assert.match(html, />Source</);
  assert.doesNotMatch(html, /A --&gt; B/);
});

test("keeps Mermaid source visible while the response is streaming", () => {
  const html = renderMarkdown("```mermaid\ngraph TD\n  A --> B\n```", { isStreaming: true });

  assert.doesNotMatch(html, /mermaid-block-loading/);
  assert.match(html, />Preview</);
  assert.match(html, /A --&gt; B/);
});

test("previews a standalone SVG response and exposes its accessible description", () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" aria-label="秋日林道上的鹈鹕"><title>备用标题</title><circle cx="5" cy="5" r="4" /></svg>';
  const html = renderMarkdown(svg);

  assert.match(html, /class="[^"]*svg-code-block/);
  assert.match(html, /秋日林道上的鹈鹕/);
  assert.match(html, /data:image\/svg\+xml;charset=utf-8,/);
  assert.match(html, />Source<\/button>/);
  assert.doesNotMatch(html, /<circle[^>]*>/);
});

test("previews fenced SVG and keeps dangerous active content out of the data URL", () => {
  const svg = '```svg\n<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script><image href="https://example.com/remote.png" /><rect width="10" height="10" /></svg>\n```';
  const html = renderMarkdown(svg);

  assert.match(html, /class="[^"]*svg-code-block/);
  assert.doesNotMatch(html, /onload/);
  assert.doesNotMatch(html, /alert/);
  assert.doesNotMatch(html, /example\.com/);
  assert.match(html, /rect/);
});

test("keeps a complete SVG response in source mode while streaming", () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10" /></svg>';
  const html = renderMarkdown(svg, { isStreaming: true });

  assert.match(html, /class="markdown-code-block"/);
  assert.match(html, />Preview<\/button>/);
  assert.match(html, /&lt;svg/);
  assert.doesNotMatch(html, /data:image\/svg\+xml/);
});

test("uses an SVG description when no title or aria-label is provided", () => {
  const html = renderMarkdown('<svg xmlns="http://www.w3.org/2000/svg"><desc>一只在秋日林道骑车的鹈鹕</desc><rect width="10" height="10" /></svg>');
  assert.match(html, /一只在秋日林道骑车的鹈鹕/);
});

test("renders fenced diff blocks through the structured patch view", () => {
  const diff = "```diff\n--- a/app.ts\n+++ b/app.ts\n@@ -1,2 +1,2 @@\n-const oldVal = 1;\n+const newVal = 2;\n keep();\n```";
  const html = renderMarkdown(diff);
  assert.match(html, /markdown-diff-block/);
  assert.match(html, /app\.ts/);
  assert.match(html, /markdown-diff-line is-removed/);
  assert.match(html, /markdown-diff-line is-added/);
  assert.match(html, /\+1/);
  assert.match(html, /-1/);
});
