import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import clipboardFiles from "../desktop/clipboard-files.cjs";

const {
  extractClipboardFilePaths,
  hasClipboardFiles,
  parseDropFilesBuffer,
  parseFileNameWBuffer,
  parseNsFilenamesPlist,
  readClipboardFiles,
} = clipboardFiles;

function buildDropFilesBuffer(paths, wide = true) {
  const header = Buffer.alloc(20);
  header.writeUInt32LE(20, 0); // pFiles
  header.writeUInt32LE(wide ? 1 : 0, 16); // fWide
  const payload = Buffer.from(`${paths.join("\0")}\0\0`, wide ? "utf16le" : "utf8");
  return Buffer.concat([header, payload]);
}

test("parses Windows CF_HDROP multi-file buffers and FileNameW single-file buffers", () => {
  const drop = buildDropFilesBuffer(["E:\\毕业论文\\访谈.docx", "E:\\毕业论文\\封面.png"], true);
  assert.deepEqual(parseDropFilesBuffer(drop), ["E:\\毕业论文\\访谈.docx", "E:\\毕业论文\\封面.png"]);

  const ansiDrop = buildDropFilesBuffer(["C:\\docs\\a.pdf"], false);
  assert.deepEqual(parseDropFilesBuffer(ansiDrop), ["C:\\docs\\a.pdf"]);

  const fileNameW = Buffer.from("E:\\毕业论文\\访谈.docx\0ignored", "utf16le");
  assert.deepEqual(parseFileNameWBuffer(fileNameW), ["E:\\毕业论文\\访谈.docx"]);

  // Malformed header offset is rejected safely.
  const bad = Buffer.alloc(24);
  bad.writeUInt32LE(999, 0);
  assert.deepEqual(parseDropFilesBuffer(bad), []);
});

test("parses macOS NSFilenamesPboardType plist with XML entities and file URLs", () => {
  const plist = Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><array><string>/Users/demo/A &amp; B.docx</string><string>/Users/demo/chart.png</string></array></plist>`,
    "utf8",
  );
  assert.deepEqual(parseNsFilenamesPlist(plist), ["/Users/demo/A & B.docx", "/Users/demo/chart.png"]);

  const mockMacClipboard = {
    has: (format) => format === "public.file-url",
    readBuffer: () => Buffer.alloc(0),
    read: (format) => format === "public.file-url" ? "file:///Users/demo/my%20paper.pdf\0" : "",
  };
  assert.equal(hasClipboardFiles(mockMacClipboard, "darwin"), true);
  assert.deepEqual(extractClipboardFilePaths(mockMacClipboard, "darwin"), ["/Users/demo/my paper.pdf"]);
});

test("reads regular clipboard files while skipping directories and enforcing size limits", async () => {
  const root = await mkdtemp(join(tmpdir(), "magent-clipboard-test-"));
  try {
    const docx = join(root, "论文.docx");
    const big = join(root, "huge.pdf");
    const dir = join(root, "folder");
    await mkdir(dir);
    await writeFile(docx, Buffer.from("PK\x03\x04hello"));
    await writeFile(big, Buffer.alloc(1024));

    const plist = Buffer.from(
      `<plist><array><string>${docx}</string><string>${dir}</string><string>${big}</string></array></plist>`,
      "utf8",
    );
    const mockClipboard = {
      has: (format) => format === "NSFilenamesPboardType",
      readBuffer: (format) => format === "NSFilenamesPboardType" ? plist : Buffer.alloc(0),
      read: () => pathToFileURL(docx).href,
    };

    const result = await readClipboardFiles(mockClipboard, {
      platform: "darwin",
      maxFileBytes: 100,
    });
    assert.equal(result.files.length, 1);
    assert.equal(result.files[0].name, "论文.docx");
    assert.equal(result.files[0].type, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    assert.equal(Buffer.from(result.files[0].data).toString(), "PK\x03\x04hello");
    assert.equal(result.skippedDirectories, 1);
    assert.equal(result.skippedTooLarge, 1);
    assert.equal(result.skippedUnavailable, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
