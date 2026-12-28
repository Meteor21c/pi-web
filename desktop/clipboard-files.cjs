"use strict";

/* eslint-disable @typescript-eslint/no-require-imports -- Bundled with the CommonJS desktop entry point. */
const { readFile, stat } = require("node:fs/promises");
const { basename, extname } = require("node:path");
const { fileURLToPath } = require("node:url");

const MAX_CLIPBOARD_FILES = 10;
const MAX_CLIPBOARD_FILE_BYTES = 25 * 1024 * 1024;
const MAX_CLIPBOARD_TOTAL_BYTES = 50 * 1024 * 1024;

const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".xml": "application/xml",
  ".html": "text/html",
  ".zip": "application/zip",
};

function decodeXmlEntities(value) {
  const named = { amp: "&", apos: "'", gt: ">", lt: "<", quot: '"' };
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, body) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      return String.fromCodePoint(Number.parseInt(body.slice(2), 16));
    }
    if (body.startsWith("#")) return String.fromCodePoint(Number.parseInt(body.slice(1), 10));
    return named[body.toLowerCase()] ?? entity;
  });
}

function parseDropFilesBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) return [];
  const pFiles = buffer.readUInt32LE(0);
  const fWide = buffer.readUInt32LE(16);
  if (pFiles < 20 || pFiles >= buffer.length) return [];
  const payload = buffer.subarray(pFiles);
  const paths = [];
  if (fWide) {
    const decoded = payload.toString("utf16le");
    for (const part of decoded.split("\0")) {
      if (!part) break;
      const trimmed = part.trim();
      if (trimmed) paths.push(trimmed);
    }
  } else {
    const decoded = payload.toString("utf8");
    for (const part of decoded.split("\0")) {
      if (!part) break;
      const trimmed = part.trim();
      if (trimmed) paths.push(trimmed);
    }
  }
  return paths;
}

function parseFileNameWBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 2) return [];
  const decoded = buffer.toString("utf16le");
  const nullIndex = decoded.indexOf("\0");
  const first = (nullIndex >= 0 ? decoded.slice(0, nullIndex) : decoded).trim();
  return first ? [first] : [];
}

function parseNsFilenamesPlist(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return [];
  const text = buffer.toString("utf8");
  if (!text.includes("<plist") || !text.includes("<string>")) return [];
  const paths = [];
  for (const match of text.matchAll(/<string>([\s\S]*?)<\/string>/gi)) {
    const value = decodeXmlEntities(match[1]).trim();
    if (value && !value.includes("\0")) paths.push(value);
  }
  return paths;
}

function parseFileUrlList(raw) {
  if (typeof raw !== "string" || !raw.trim()) return [];
  const paths = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.replace(/\0+$/g, "").trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (!trimmed.toLowerCase().startsWith("file://")) continue;
    try {
      const converted = fileURLToPath(trimmed);
      if (converted && !converted.includes("\0")) paths.push(converted);
    } catch {
      // Ignore malformed file URL entries.
    }
  }
  return paths;
}

function safeReadBuffer(clipboard, format) {
  try {
    return clipboard.readBuffer(format);
  } catch {
    return Buffer.alloc(0);
  }
}

function safeReadText(clipboard, format) {
  try {
    return clipboard.read(format);
  } catch {
    return "";
  }
}

function extractClipboardFilePaths(clipboard, platform = process.platform) {
  if (!clipboard) return [];
  const seen = new Set();
  const add = (items) => {
    for (const item of items) {
      if (typeof item === "string" && item.trim() && !item.includes("\0")) {
        seen.add(item.trim());
      }
    }
  };

  if (platform === "win32") {
    add(parseDropFilesBuffer(safeReadBuffer(clipboard, "CF_HDROP")));
    if (seen.size === 0) add(parseFileNameWBuffer(safeReadBuffer(clipboard, "FileNameW")));
  } else if (platform === "darwin") {
    add(parseNsFilenamesPlist(safeReadBuffer(clipboard, "NSFilenamesPboardType")));
    if (seen.size === 0) add(parseFileUrlList(safeReadText(clipboard, "public.file-url")));
  } else {
    add(parseFileUrlList(safeReadText(clipboard, "text/uri-list")));
  }
  return [...seen];
}

function hasClipboardFiles(clipboard, platform = process.platform) {
  if (!clipboard) return false;
  try {
    if (platform === "win32") {
      if (typeof clipboard.has === "function" && (clipboard.has("CF_HDROP") || clipboard.has("FileNameW"))) {
        return true;
      }
      return extractClipboardFilePaths(clipboard, platform).length > 0;
    }
    if (platform === "darwin") {
      if (typeof clipboard.has === "function"
        && (clipboard.has("NSFilenamesPboardType") || clipboard.has("public.file-url"))) {
        return true;
      }
      return extractClipboardFilePaths(clipboard, platform).length > 0;
    }
    return extractClipboardFilePaths(clipboard, platform).length > 0;
  } catch {
    return false;
  }
}

function inferMimeType(fileName) {
  return MIME_BY_EXT[extname(fileName).toLowerCase()] ?? "application/octet-stream";
}

async function readClipboardFiles(clipboard, options = {}) {
  const {
    platform = process.platform,
    maxFiles = MAX_CLIPBOARD_FILES,
    maxFileBytes = MAX_CLIPBOARD_FILE_BYTES,
    maxTotalBytes = MAX_CLIPBOARD_TOTAL_BYTES,
  } = options;

  const paths = extractClipboardFilePaths(clipboard, platform);
  const files = [];
  let skippedDirectories = 0;
  let skippedTooLarge = 0;
  let skippedUnavailable = 0;
  let totalBytes = 0;

  for (const filePath of paths.slice(0, maxFiles)) {
    let info;
    try {
      info = await stat(filePath);
    } catch {
      skippedUnavailable += 1;
      continue;
    }
    if (info.isDirectory()) {
      skippedDirectories += 1;
      continue;
    }
    if (!info.isFile()) {
      skippedUnavailable += 1;
      continue;
    }
    if (info.size > maxFileBytes || totalBytes + info.size > maxTotalBytes) {
      skippedTooLarge += 1;
      continue;
    }
    try {
      const content = await readFile(filePath);
      if (content.byteLength > maxFileBytes || totalBytes + content.byteLength > maxTotalBytes) {
        skippedTooLarge += 1;
        continue;
      }
      totalBytes += content.byteLength;
      const name = basename(filePath);
      files.push({
        name,
        type: inferMimeType(name),
        data: new Uint8Array(content.buffer, content.byteOffset, content.byteLength),
      });
    } catch {
      skippedUnavailable += 1;
    }
  }

  return {
    files,
    skippedDirectories,
    skippedTooLarge,
    skippedUnavailable,
    truncatedCount: Math.max(0, paths.length - maxFiles),
  };
}

module.exports = {
  extractClipboardFilePaths,
  hasClipboardFiles,
  parseDropFilesBuffer,
  parseFileNameWBuffer,
  parseFileUrlList,
  parseNsFilenamesPlist,
  readClipboardFiles,
};
