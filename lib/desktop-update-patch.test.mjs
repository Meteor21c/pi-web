import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import patcher from "../desktop/update-patch.cjs";

const { applyDesktopPatch, createDesktopPatch } = patcher;
const run = promisify(execFile);
const cli = fileURLToPath(new URL("../desktop/update-patch.cjs", import.meta.url));
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

async function fixture(t, names) {
  const path = await mkdtemp(join(tmpdir(), "magent-desktop-patch-"));
  const files = Object.fromEntries(names.map((name) => [name, join(path, name)]));
  t.after(async () => {
    for (const file of Object.values(files)) {
      await unlink(file).catch((error) => { if (error.code !== "ENOENT") throw error; });
    }
    await rmdir(path);
  });
  return { path, files };
}

test("reconstructs an installer after inserted and replaced bytes shift the old offsets", async (t) => {
  const { files } = await fixture(t, ["base", "target", "patch", "restored"]);
  const base = randomBytes(4 * 1024 * 1024);
  const target = Buffer.concat([
    base.subarray(0, 750000), randomBytes(153191), base.subarray(750000, 2000000),
    randomBytes(3011), base.subarray(2000357),
  ]);
  const expected = { expectedBytes: target.length, expectedSha256: sha256(target) };
  await writeFile(files.base, base);
  await writeFile(files.target, target);
  const patch = await createDesktopPatch({
    ...expected, basePath: files.base, targetPath: files.target, outputPath: files.patch,
  });
  assert.ok(patch.bytes < target.length / 3);
  assert.equal(patch.baseSha256, sha256(base));
  assert.equal(patch.sha256, sha256(await readFile(files.patch)));
  await applyDesktopPatch({
    ...expected, basePath: files.base, patchPath: files.patch, outputPath: files.restored,
  });
  assert.deepEqual(await readFile(files.restored), target);
});

test("unrelated installers omit the patch and retain both inputs", async (t) => {
  const { files } = await fixture(t, ["base", "target", "patch"]);
  const base = Buffer.alloc(320000, 17);
  const target = Buffer.alloc(320000, 33);
  await writeFile(files.base, base);
  await writeFile(files.target, target);
  assert.equal(await createDesktopPatch({
    basePath: files.base, targetPath: files.target, outputPath: files.patch,
    expectedBytes: target.length, expectedSha256: sha256(target),
  }), null);
  await assert.rejects(readFile(files.patch), { code: "ENOENT" });
  assert.deepEqual(await readFile(files.base), base);
  assert.deepEqual(await readFile(files.target), target);
});

test("an installer with only a small reusable prefix still uses the full download", async (t) => {
  const { files } = await fixture(t, ["base", "target", "patch"]);
  const base = Buffer.alloc(256 * 1024, 17);
  const target = Buffer.concat([base, Buffer.alloc(8 * 1024 * 1024, 33)]);
  await writeFile(files.base, base);
  await writeFile(files.target, target);
  assert.equal(await createDesktopPatch({
    basePath: files.base, targetPath: files.target, outputPath: files.patch,
    expectedBytes: target.length, expectedSha256: sha256(target),
  }), null);
  await assert.rejects(readFile(files.patch), { code: "ENOENT" });
});

test("rejects wrong base bytes, keeps existing output, and checks patch bounds", async (t) => {
  const { files } = await fixture(t, ["base", "target", "patch", "restored"]);
  const base = Buffer.alloc(320000, 17);
  const target = Buffer.concat([base, Buffer.from("new")]);
  const expected = { expectedBytes: target.length, expectedSha256: sha256(target) };
  await writeFile(files.base, base);
  await writeFile(files.target, target);
  await createDesktopPatch({
    ...expected, basePath: files.base, targetPath: files.target, outputPath: files.patch,
  });
  const apply = () => applyDesktopPatch({
    ...expected, basePath: files.base, patchPath: files.patch, outputPath: files.restored,
  });
  await writeFile(files.restored, "keep");
  await assert.rejects(apply, { code: "EEXIST" });
  assert.equal(await readFile(files.restored, "utf8"), "keep");
  await unlink(files.restored);
  await writeFile(files.base, Buffer.alloc(base.length, 99));
  await assert.rejects(apply, /SHA-256 or size mismatch/);
  await assert.rejects(readFile(files.restored), { code: "ENOENT" });

  const badOffset = Buffer.concat([Buffer.from("MGTPTCH1"), Buffer.alloc(9)]);
  badOffset[8] = 1;
  badOffset.writeUInt32LE(1, 9);
  badOffset.writeUInt32LE(base.length, 13);
  await writeFile(files.patch, badOffset);
  await assert.rejects(apply, /outside the installer or patch/);
  await assert.rejects(readFile(files.restored), { code: "ENOENT" });
});

test("release CLI emits patch metadata while leaving the supplied manifest unmodified", async (t) => {
  const baseName = "MeteorAgent-Desktop-Beta-0.1.32-macOS-arm64.dmg";
  const targetName = "MeteorAgent-Desktop-Beta-0.1.33-macOS-arm64.dmg";
  const patchName = "MeteorAgent-Desktop-Beta-0.1.32-to-0.1.33-macos-arm64.patch";
  const { path, files } = await fixture(t, [baseName, targetName, patchName, "input.json", "output.json"]);
  const base = randomBytes(1024 * 1024);
  const target = Buffer.concat([base, Buffer.from("new")]);
  const installer = { artifact: targetName, bytes: target.length, sha256: sha256(target) };
  const manifest = { version: "0.1.33", installers: { "macos-arm64": installer } };
  await writeFile(files[baseName], base);
  await writeFile(files[targetName], target);
  await writeFile(files["input.json"], JSON.stringify(manifest));

  await run(process.execPath, [cli, "--manifest", files["input.json"], "--manifest-out", files["output.json"],
    "--output-dir", path, "--from", "0.1.32", "--platform", "macos-arm64",
    "--base", files[baseName], "--target", files[targetName]]);

  const bytes = await readFile(files[patchName]);
  const actual = JSON.parse(await readFile(files["output.json"], "utf8"));
  assert.deepEqual(actual, {
    ...manifest,
    patches: { "macos-arm64": { "0.1.32": {
      artifact: patchName, bytes: bytes.length, sha256: sha256(bytes), baseSha256: sha256(base),
    } } },
  });
  assert.equal(await readFile(files["input.json"], "utf8"), JSON.stringify(manifest));
});
