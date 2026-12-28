import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { access, mkdtemp, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { toNativePath } from "./paths";

const DOCPARSER_COMPAT_EXTENSION_NAME = "meteoragent-docparser-compat";
const PREVIEW_CHAR_LIMIT = 4_000;
const LIBREOFFICE_MISSING_RE = /LibreOffice is not installed/i;

const OPTIONAL_BLANK_STRING_FIELDS: Record<string, readonly string[]> = {
  document_parse: [
    "targetPages",
    "screenshotPages",
    "ocrLanguage",
    "ocrServerUrl",
    "password",
    "tessdataPath",
  ],
  document_search: [
    "targetPages",
    "ocrLanguage",
    "ocrServerUrl",
    "password",
    "tessdataPath",
  ],
  document_screenshot: [
    "pages",
    "password",
  ],
};

export interface DocparserCompatOptions {
  /** Optional project-boundary check before falling back to local DOCX extraction. */
  canReadPath?: (targetPath: string) => boolean;
  /** Notify the session about newly generated temp output artifacts so `read` can inspect them. */
  onArtifactsCreated?: (details: Record<string, unknown>) => void;
  /** Override DOCX text extractor in tests. */
  extractDocxText?: (filePath: string) => Promise<string>;
  /** Override temp root in tests. */
  tempRoot?: string;
}

/**
 * Strip empty/whitespace-only optional string parameters before `pi-docparser`
 * validates them. Models frequently serialize unset optional schema fields as
 * `""`, which causes `pi-docparser@4.0.0` to reject `targetPages: ""` or
 * `screenshotPages: ""`.
 */
export function normalizeDocparserInput(toolName: string, input: Record<string, unknown>): void {
  const fields = OPTIONAL_BLANK_STRING_FIELDS[toolName];
  if (!fields) return;
  for (const field of fields) {
    const value = input[field];
    if (typeof value === "string" && value.trim() === "") {
      delete input[field];
    }
  }
}

function resolveDocparserPath(rawPath: string, cwd: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  let value = trimmed.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "");
  if (process.platform === "win32" && !value.includes("\\")) {
    const shellDrive = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(value);
    if (shellDrive) value = `${shellDrive[1]}:\\${shellDrive[2] ?? ""}`;
  }
  if (value === "~") value = homedir();
  else if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) {
    value = resolve(homedir(), value.slice(2));
  }
  try {
    if (value.startsWith("file://")) value = fileURLToPath(value);
  } catch {
    return null;
  }
  return resolve(cwd, toNativePath(value));
}

function extractErrorText(content: ReadonlyArray<{ type: string; text?: string }>): string {
  return content
    .filter((item) => item.type === "text" && typeof item.text === "string")
    .map((item) => item.text ?? "")
    .join("\n");
}

async function defaultExtractDocxText(filePath: string): Promise<string> {
  const mammoth = await import("mammoth");
  const result = await mammoth.extractRawText({ path: filePath });
  return result.value ?? "";
}

function buildDocxFallbackSummary(options: {
  sourcePath: string;
  resolvedPath: string;
  outputPath: string;
  text: string;
  format: "text" | "json";
}): string {
  const truncated = options.text.length > PREVIEW_CHAR_LIMIT;
  const preview = truncated ? options.text.slice(0, PREVIEW_CHAR_LIMIT) : options.text;
  const lines = [
    `Source: ${options.sourcePath}`,
    `Resolved path: ${options.resolvedPath}`,
    `Output format: ${options.format} (native DOCX fallback)`,
    `Output file: ${options.outputPath}`,
    "Note: 当前电脑未安装 LibreOffice，已自动使用内置 DOCX 原生文本解析器提取正文（UTF-8）。如需页面截图或版面还原，请安装 LibreOffice 后重试。",
    "",
    "Preview:",
    preview || "(文档正文为空)",
  ];
  if (truncated) {
    lines.push("", `Preview truncated. Use read on ${options.outputPath} for the full parsed output.`);
  }
  return lines.join("\n");
}

function buildMissingLibreOfficeMessage(toolName: string, extension: string, requestedScreenshots: boolean): string {
  if (extension === ".docx" && requestedScreenshots) {
    return [
      "当前电脑未安装 LibreOffice，无法生成 DOCX 页面截图。",
      "如果只需读取正文文本，请省略 screenshotPages 参数重新调用 document_parse（支持免 LibreOffice 原生提取 DOCX 纯文本）。",
      "如需页面截图或版面检查，请前往 https://www.libreoffice.org 安装 LibreOffice 后重试。",
    ].join("\n");
  }
  if (extension === ".csv" || extension === ".tsv") {
    return "当前电脑未安装 LibreOffice，无法通过文档转换器处理该表格；CSV/TSV 为纯文本文件，可直接改用 read 工具读取。";
  }
  if (toolName === "document_screenshot") {
    return "当前电脑未安装 LibreOffice，无法渲染 Office 文档页面截图。如需截图功能，请前往 https://www.libreoffice.org 安装 LibreOffice 后重试。";
  }
  return "当前电脑未安装 LibreOffice，暂时无法转换该 Office 文档（如 PPTX/XLSX/旧版 DOC）。如需解析此类格式或生成页面截图，请前往 https://www.libreoffice.org 安装 LibreOffice 后重试。";
}

function searchPlainText(text: string, phrase: string, maxResults = 20): string {
  const needle = phrase.trim();
  if (!needle) return "未提供有效的检索词。";
  const needleLower = needle.toLocaleLowerCase();
  const lines = text.split(/\r?\n/);
  const matches: string[] = [];
  for (let i = 0; i < lines.length && matches.length < maxResults; i += 1) {
    const line = lines[i];
    if (line.toLocaleLowerCase().includes(needleLower)) {
      matches.push(`第 ${i + 1} 段：${line.trim().slice(0, 300)}`);
    }
  }
  if (matches.length === 0) {
    return `已使用内置 DOCX 原生文本解析器检索“${needle}”，未找到匹配内容。`;
  }
  return [
    `已使用内置 DOCX 原生文本解析器检索“${needle}”，共匹配 ${matches.length} 处（免 LibreOffice）：`,
    ...matches,
  ].join("\n");
}

/**
 * Host compatibility layer for `pi-docparser`:
 * 1. Normalizes blank optional string arguments (`targetPages: ""`, `screenshotPages: ""`)
 *    before the plugin validates them.
 * 2. Transparently falls back to built-in `mammoth` plain-text extraction for `.docx`
 *    when LibreOffice is not installed and screenshots are not requested.
 * 3. Replaces raw multi-OS English dependency install errors with concise Chinese guidance.
 */
export function createDocparserCompatExtension(options: DocparserCompatOptions = {}): InlineExtension {
  const extractDocxText = options.extractDocxText ?? defaultExtractDocxText;
  const tempRoot = options.tempRoot ?? tmpdir();

  return {
    name: DOCPARSER_COMPAT_EXTENSION_NAME,
    hidden: true,
    factory(pi) {
      pi.on("tool_call", (event) => {
        if (event.toolName in OPTIONAL_BLANK_STRING_FIELDS && event.input && typeof event.input === "object") {
          normalizeDocparserInput(event.toolName, event.input as Record<string, unknown>);
        }
        return undefined;
      });

      pi.on("tool_result", async (event, ctx) => {
        if (!event.isError || !(event.toolName in OPTIONAL_BLANK_STRING_FIELDS)) {
          return undefined;
        }
        const errorText = extractErrorText(event.content);
        if (!LIBREOFFICE_MISSING_RE.test(errorText)) {
          return undefined;
        }

        const input = (event.input ?? {}) as Record<string, unknown>;
        const rawPath = typeof input.path === "string" ? input.path : "";
        const resolvedPath = rawPath ? resolveDocparserPath(rawPath, ctx.cwd) : null;
        const ext = resolvedPath ? extname(resolvedPath).toLowerCase() : "";
        const requestedScreenshots = typeof input.screenshotPages === "string" && input.screenshotPages.trim().length > 0;

        if (ext === ".docx" && resolvedPath && !requestedScreenshots
          && (event.toolName === "document_parse" || event.toolName === "document_search")) {
          if (options.canReadPath && !options.canReadPath(resolvedPath)) {
            return {
              content: [{ type: "text", text: "该文件路径不在当前项目的可访问文件夹内，或文件已不可用。" }],
              isError: true,
            };
          }
          try {
            await access(resolvedPath, fsConstants.R_OK);
            const rawText = await extractDocxText(resolvedPath);
            if (event.toolName === "document_search") {
              const phrase = typeof input.phrase === "string" ? input.phrase : "";
              return {
                content: [{ type: "text", text: searchPlainText(rawText, phrase) }],
                details: {
                  sourcePath: rawPath,
                  resolvedPath,
                  fallback: "mammoth",
                },
                isError: false,
              };
            }

            const format: "text" | "json" = input.format === "json" ? "json" : "text";
            const outputDir = await mkdtemp(join(tempRoot, "pi-document-parse-"));
            const outputPath = join(outputDir, format === "json" ? "parsed.json" : "parsed.txt");
            const serialized = format === "json"
              ? JSON.stringify({
                  sourcePath: rawPath,
                  resolvedPath,
                  fallback: "mammoth",
                  text: rawText,
                }, null, 2)
              : rawText;
            await writeFile(outputPath, serialized, "utf8");
            const details: Record<string, unknown> = {
              sourcePath: rawPath,
              resolvedPath,
              outputFormat: format,
              outputPath,
              outputDir,
              fallback: "mammoth",
              warnings: ["LibreOffice 未安装，已使用内置 DOCX 原生文本解析器提取正文。"],
            };
            options.onArtifactsCreated?.(details);
            return {
              content: [{
                type: "text",
                text: buildDocxFallbackSummary({
                  sourcePath: rawPath,
                  resolvedPath,
                  outputPath,
                  text: rawText,
                  format,
                }),
              }],
              details,
              isError: false,
            };
          } catch {
            // Fall through to the concise Chinese dependency message below.
          }
        }

        return {
          content: [{ type: "text", text: buildMissingLibreOfficeMessage(event.toolName, ext, requestedScreenshots) }],
          isError: true,
        };
      });
    },
  };
}
