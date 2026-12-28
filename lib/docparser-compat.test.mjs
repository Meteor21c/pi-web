import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const {
  createDocparserCompatExtension,
  normalizeDocparserInput,
} = await createJiti(import.meta.url).import("./docparser-compat.ts");

function attachHandlers(extension) {
  const handlers = new Map();
  extension.factory({
    on(eventName, handler) {
      handlers.set(eventName, handler);
    },
  });
  return handlers;
}

test("normalizes blank optional string fields for document_parse, document_search, and document_screenshot", () => {
  const parseInput = {
    path: "E:/thesis/interview.docx",
    targetPages: "",
    screenshotPages: "   ",
    password: "",
    format: "text",
  };
  normalizeDocparserInput("document_parse", parseInput);
  assert.deepEqual(parseInput, { path: "E:/thesis/interview.docx", format: "text" });

  const nonEmptyInput = {
    path: "doc.pdf",
    targetPages: "1-3",
    screenshotPages: "1",
  };
  normalizeDocparserInput("document_parse", nonEmptyInput);
  assert.deepEqual(nonEmptyInput, { path: "doc.pdf", targetPages: "1-3", screenshotPages: "1" });

  const shotInput = { path: "doc.pdf", pages: "  " };
  normalizeDocparserInput("document_screenshot", shotInput);
  assert.deepEqual(shotInput, { path: "doc.pdf" });
});

test("falls back to native DOCX text extraction when LibreOffice is missing and no screenshots are requested", async () => {
  const root = await mkdtemp(join(tmpdir(), "magent-docparser-compat-"));
  const tempRoot = await mkdtemp(join(tmpdir(), "magent-docparser-out-"));
  try {
    const docxPath = join(root, "访谈记录.docx");
    await writeFile(docxPath, "fake-docx-placeholder");
    const createdArtifacts = [];

    const handlers = attachHandlers(createDocparserCompatExtension({
      canReadPath: (target) => target === docxPath,
      onArtifactsCreated: (details) => createdArtifacts.push(details),
      extractDocxText: async () => "第一章 绪论\n这是中文论文访谈正文内容。",
      tempRoot,
    }));

    const toolCall = handlers.get("tool_call");
    const input = { path: docxPath, targetPages: "", screenshotPages: "" };
    toolCall({ type: "tool_call", toolName: "document_parse", input });
    assert.equal("targetPages" in input, false);
    assert.equal("screenshotPages" in input, false);

    const toolResult = handlers.get("tool_result");
    const rewritten = await toolResult({
      type: "tool_result",
      toolName: "document_parse",
      input,
      content: [{ type: "text", text: "LibreOffice is not installed. Please install LibreOffice to convert office documents." }],
      isError: true,
    }, { cwd: root });

    assert.equal(rewritten.isError, false);
    assert.match(rewritten.content[0].text, /这是中文论文访谈正文内容/);
    assert.match(rewritten.content[0].text, /内置 DOCX 原生文本解析器/);
    assert.equal(createdArtifacts.length, 1);
    const saved = await readFile(rewritten.details.outputPath, "utf8");
    assert.equal(saved, "第一章 绪论\n这是中文论文访谈正文内容。");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("enforces project read boundary during DOCX fallback and gives Chinese guidance when screenshots are requested", async () => {
  const root = await mkdtemp(join(tmpdir(), "magent-docparser-guard-"));
  try {
    const docxPath = join(root, "secret.docx");
    await writeFile(docxPath, "placeholder");

    const blockedHandlers = attachHandlers(createDocparserCompatExtension({
      canReadPath: () => false,
      extractDocxText: async () => "should not be read",
    }));
    const blocked = await blockedHandlers.get("tool_result")({
      type: "tool_result",
      toolName: "document_parse",
      input: { path: docxPath },
      content: [{ type: "text", text: "LibreOffice is not installed." }],
      isError: true,
    }, { cwd: root });
    assert.equal(blocked.isError, true);
    assert.match(blocked.content[0].text, /不在当前项目的可访问文件夹内/);

    const screenshotHandlers = attachHandlers(createDocparserCompatExtension({
      canReadPath: () => true,
      extractDocxText: async () => "text",
    }));
    const needsLo = await screenshotHandlers.get("tool_result")({
      type: "tool_result",
      toolName: "document_parse",
      input: { path: docxPath, screenshotPages: "1" },
      content: [{ type: "text", text: "LibreOffice is not installed." }],
      isError: true,
    }, { cwd: root });
    assert.equal(needsLo.isError, true);
    assert.match(needsLo.content[0].text, /省略 screenshotPages/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
