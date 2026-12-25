import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  decodeEditableText,
  encodeEditedText,
  inspectEditableFile,
  sha256Hex,
  textEditBlock,
  TextEditError,
  writeEditedTextFile,
} = await jiti.import("./text-edit.ts");

function makeWorkspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "text-edit-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("detects UTF-16, binary, and mixed line endings while allowing clean UTF-8 LF/CRLF/BOM", () => {
  assert.equal(textEditBlock(Buffer.from("hello\nworld\n", "utf8")), null);
  assert.equal(textEditBlock(Buffer.from("hello\r\nworld\r\n", "utf8")), null);
  assert.equal(textEditBlock(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("bom\n", "utf8")])), null);
  assert.equal(textEditBlock(Buffer.from("mix\r\nand\n", "utf8")), "lineEndings");
  assert.equal(textEditBlock(Buffer.from("lone\rcr", "utf8")), "lineEndings");
  assert.equal(textEditBlock(Buffer.from([0xff, 0xfe, 0x61, 0x00])), "encoding");
  assert.equal(textEditBlock(Buffer.from([0x61, 0x00, 0x62])), "encoding");
});

test("preserves original UTF-8 BOM and CRLF line endings when saving edited LF text", () => {
  const original = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from("line1\r\nline2\r\n", "utf8"),
  ]);
  assert.equal(decodeEditableText(original), "line1\nline2\n");
  const encoded = encodeEditedText("line1\nupdated\n", original);
  assert.deepEqual(
    encoded,
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("line1\r\nupdated\r\n", "utf8")]),
  );
});

test("writes atomically with SHA-256 concurrency check and returns 409 conflict on disk change", (t) => {
  const root = makeWorkspace(t);
  const file = join(root, "notes.txt");
  writeFileSync(file, "v1\n", "utf8");

  const info = inspectEditableFile(file, [root]);
  assert.equal(info.editable, true);

  const saved = writeEditedTextFile(file, "v2\n", info.sha256, [root]);
  assert.equal(fs.readFileSync(file, "utf8"), "v2\n");
  assert.equal(saved.sha256, sha256Hex(Buffer.from("v2\n", "utf8")));

  // Reusing the stale v1 hash triggers a 409 conflict carrying latestHash & latestContent.
  assert.throws(
    () => writeEditedTextFile(file, "stale-edit\n", info.sha256, [root]),
    (err) => (
      err instanceof TextEditError
      && err.status === 409
      && err.details?.conflict === true
      && err.details?.latestHash === saved.sha256
      && err.details?.latestContent === "v2\n"
    ),
  );
});

test("rejects symlinks, .git paths, non-existent files, and paths outside allowed roots", (t) => {
  const root = makeWorkspace(t);
  const outside = makeWorkspace(t);
  const outsideFile = join(outside, "secret.txt");
  writeFileSync(outsideFile, "nope\n", "utf8");

  const link = join(root, "escape.txt");
  symlinkSync(outsideFile, link);

  const gitDir = join(root, ".git");
  mkdirSync(gitDir);
  const gitConfig = join(gitDir, "config");
  writeFileSync(gitConfig, "[core]\n", "utf8");

  const hash = sha256Hex(Buffer.from("nope\n", "utf8"));
  assert.equal(inspectEditableFile(link, [root]).editable, false);
  assert.equal(inspectEditableFile(gitConfig, [root]).editable, false);
  assert.equal(inspectEditableFile(outsideFile, [root]).editable, false);

  assert.throws(() => writeEditedTextFile(link, "x\n", hash, [root]), (err) => err instanceof TextEditError && err.status === 403);
  assert.throws(() => writeEditedTextFile(gitConfig, "x\n", hash, [root]), (err) => err instanceof TextEditError && err.status === 403);
  assert.throws(() => writeEditedTextFile(join(root, "new.txt"), "x\n", hash, [root]), (err) => err instanceof TextEditError && err.status === 404);
  assert.throws(() => writeEditedTextFile(outsideFile, "x\n", hash, [root]), (err) => err instanceof TextEditError && err.status === 403);
});
