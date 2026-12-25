import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isFilePathAllowed } from "./file-access";

export const MAX_TEXT_EDIT_BYTES = 1024 * 1024;
export const MAX_TEXT_EDIT_REQUEST_BYTES = 2 * 1024 * 1024;

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const SHORT_GIT_SEGMENT = /^git~\d+$/i;

export type TextEditBlockReason = "encoding" | "lineEndings" | "size" | "access";

export type TextEditInfo =
  | { editable: true; sha256: string }
  | { editable: false; reason: TextEditBlockReason };

export class TextEditError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: { conflict?: boolean; latestHash?: string; latestContent?: string },
  ) {
    super(message);
    this.name = "TextEditError";
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function hasUtf8Bom(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
}

function hasUtf16Bom(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && (
    (bytes[0] === 0xff && bytes[1] === 0xfe)
    || (bytes[0] === 0xfe && bytes[1] === 0xff)
  );
}

function countLineBreaks(bytes: Uint8Array): { lf: number; crlf: number; cr: number } {
  let lf = 0;
  let crlf = 0;
  let cr = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] === 0x0d) {
      if (i + 1 < bytes.length && bytes[i + 1] === 0x0a) {
        crlf += 1;
        i += 1;
      } else {
        cr += 1;
      }
    } else if (bytes[i] === 0x0a) {
      lf += 1;
    }
  }
  return { lf, crlf, cr };
}

export function textEditBlock(bytes: Uint8Array): Exclude<TextEditBlockReason, "access"> | null {
  if (bytes.byteLength > MAX_TEXT_EDIT_BYTES) return "size";
  if (hasUtf16Bom(bytes)) return "encoding";
  const body = hasUtf8Bom(bytes) ? bytes.subarray(3) : bytes;
  if (body.includes(0)) return "encoding";
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return "encoding";
  }
  const breaks = countLineBreaks(body);
  if (breaks.cr > 0 || (breaks.crlf > 0 && breaks.lf > 0)) return "lineEndings";
  return null;
}

export function textEditInfo(bytes: Uint8Array): TextEditInfo {
  const reason = textEditBlock(bytes);
  return reason ? { editable: false, reason } : { editable: true, sha256: sha256Hex(bytes) };
}

export function decodeEditableText(bytes: Uint8Array): string {
  const body = hasUtf8Bom(bytes) ? bytes.subarray(3) : bytes;
  return new TextDecoder("utf-8", { fatal: true }).decode(body).replace(/\r\n/g, "\n");
}

/**
 * Re-encodes editor LF text preserving the original file's UTF-8 BOM and
 * CRLF vs LF line endings so edits never introduce noisy formatting diffs.
 */
export function encodeEditedText(text: string, current: Uint8Array): Buffer {
  if (text.includes("\r")) {
    throw new TextEditError(400, "Text must use LF line breaks");
  }
  const block = textEditBlock(current);
  if (block) {
    throw new TextEditError(409, "This file can no longer be edited in place");
  }
  const body = hasUtf8Bom(current) ? current.subarray(3) : current;
  const usesCrlf = countLineBreaks(body).crlf > 0;
  const encoded = Buffer.from(usesCrlf ? text.replace(/\n/g, "\r\n") : text, "utf8");
  if (encoded.byteLength > MAX_TEXT_EDIT_BYTES) {
    throw new TextEditError(413, "Edited file exceeds 1 MiB limit");
  }
  return hasUtf8Bom(current) ? Buffer.concat([UTF8_BOM, encoded]) : encoded;
}

function hasForbiddenEditSegment(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    // Allow Windows drive prefix like "C:" at index 0 only.
    if (seg.includes(":") && !(i === 0 && /^[A-Za-z]:$/.test(seg))) return true;
    const lower = seg.toLowerCase();
    if (lower === ".git" || SHORT_GIT_SEGMENT.test(lower)) return true;
  }
  return false;
}

/**
 * Validates that `filePath` is an existing regular non-symlink file inside
 * one of the allowed workspace roots and outside `.git` metadata.
 */
export function resolveEditableFilePath(
  filePath: string,
  allowedRoots: Iterable<string>,
): string {
  if (!filePath || hasForbiddenEditSegment(filePath)) {
    throw new TextEditError(403, "This path cannot be edited");
  }
  const resolved = path.resolve(filePath);
  const rootSet = allowedRoots instanceof Set ? allowedRoots : new Set(allowedRoots);
  if (!isFilePathAllowed(resolved, rootSet)) {
    throw new TextEditError(403, "Access denied");
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(resolved);
  } catch {
    throw new TextEditError(404, "File not found");
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new TextEditError(403, "Only regular workspace files can be edited");
  }

  const realTarget = fs.realpathSync(resolved);
  if (hasForbiddenEditSegment(realTarget)) {
    throw new TextEditError(403, "This path cannot be edited");
  }
  const realRoots = new Set<string>();
  for (const root of allowedRoots) {
    try {
      realRoots.add(fs.realpathSync(root));
    } catch {
      // Skip non-existent roots
    }
  }
  if (!isFilePathAllowed(realTarget, realRoots)) {
    throw new TextEditError(403, "Access denied");
  }
  return realTarget;
}

export function inspectEditableFile(
  filePath: string,
  allowedRoots: Iterable<string>,
): TextEditInfo {
  let realTarget: string;
  try {
    realTarget = resolveEditableFilePath(filePath, allowedRoots);
  } catch {
    return { editable: false, reason: "access" };
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(realTarget);
  } catch {
    return { editable: false, reason: "access" };
  }
  if (stat.size > MAX_TEXT_EDIT_BYTES) return { editable: false, reason: "size" };
  try {
    const bytes = fs.readFileSync(realTarget);
    return textEditInfo(bytes);
  } catch {
    return { editable: false, reason: "access" };
  }
}

export function writeEditedTextFile(
  filePath: string,
  text: unknown,
  expectedHash: unknown,
  allowedRoots: Iterable<string>,
): { sha256: string; size: number; mtimeMs: number } {
  if (typeof text !== "string") {
    throw new TextEditError(400, "text must be a string");
  }
  if (typeof expectedHash !== "string" || !/^[a-f0-9]{64}$/i.test(expectedHash)) {
    throw new TextEditError(400, "expectedHash must be a SHA-256 hex string");
  }

  const realTarget = resolveEditableFilePath(filePath, allowedRoots);
  const stat = fs.lstatSync(realTarget);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new TextEditError(403, "Only regular workspace files can be edited");
  }
  if (stat.size > MAX_TEXT_EDIT_BYTES) {
    throw new TextEditError(413, "File is too large to edit in place");
  }

  const currentBytes = fs.readFileSync(realTarget);
  const currentHash = sha256Hex(currentBytes);
  if (currentHash !== expectedHash.toLowerCase()) {
    const block = textEditBlock(currentBytes);
    throw new TextEditError(409, "File changed on disk since you started editing", {
      conflict: true,
      latestHash: currentHash,
      ...(block === null ? { latestContent: decodeEditableText(currentBytes) } : {}),
    });
  }

  const nextBytes = encodeEditedText(text, currentBytes);
  const dir = path.dirname(realTarget);
  const base = path.basename(realTarget);
  const tmpPath = path.join(dir, `.${base}.edit-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`);

  try {
    fs.writeFileSync(tmpPath, nextBytes, { mode: stat.mode & 0o777, flag: "wx" });
    // Re-check symlink right before rename.
    const latestLstat = fs.lstatSync(realTarget);
    if (latestLstat.isSymbolicLink() || !latestLstat.isFile()) {
      throw new TextEditError(403, "Target changed to a non-regular file");
    }
    fs.renameSync(tmpPath, realTarget);
  } catch (error) {
    try { fs.unlinkSync(tmpPath); } catch { /* best-effort cleanup */ }
    throw error;
  }

  const nextStat = fs.statSync(realTarget);
  return {
    sha256: sha256Hex(nextBytes),
    size: nextStat.size,
    mtimeMs: nextStat.mtimeMs,
  };
}
