"use strict";

/* eslint-disable @typescript-eslint/no-require-imports -- Shared by the standalone Node CLI and the desktop updater. */
const { createHash } = require("node:crypto");
const { constants } = require("node:fs");
const { lstat, open, readFile, unlink } = require("node:fs/promises");
const { basename, join } = require("node:path");
const { parseArgs } = require("node:util");

const MAGIC = Buffer.from("MGTPTCH1");
const COPY = 1;
const LITERAL = 2;
const MAX_INSTALLER_BYTES = 2 * 1024 * 1024 * 1024 - 1;
const MAX_PATCH_RATIO = 0.95;
const MIN_CHUNK_BYTES = 8 * 1024;
const MAX_CHUNK_BYTES = 256 * 1024;
const CHUNK_MASK = (64 * 1024) - 1;
const SHA256 = /^[a-f0-9]{64}$/;
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const INSTALLER_SUFFIX = {
  "macos-arm64": "macOS-arm64.dmg",
  "windows-x64": "Windows-x64-Setup.exe",
};

const gear = new Uint32Array(256);
let seed = 0x89140c3d;
for (let index = 0; index < gear.length; index += 1) {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  gear[index] = seed;
}

function validSize(size) {
  return Number.isSafeInteger(size) && size > 0 && size <= MAX_INSTALLER_BYTES;
}

async function openRegular(path) {
  const before = await lstat(path);
  if (!before.isFile() || !validSize(before.size)) throw new Error("Invalid installer or patch file");
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = await file.stat();
    if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size) {
      throw new Error("Installer or patch changed while opening");
    }
    return { file, size: after.size };
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function readExactly(file, buffer, length, position) {
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(buffer, offset, length - offset, position + offset);
    if (!bytesRead) throw new Error("Truncated installer or patch");
    offset += bytesRead;
  }
  return buffer.subarray(0, length);
}

async function writeAll(file, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await file.write(buffer, offset, buffer.length - offset);
    if (!bytesWritten) throw new Error("Could not write the complete installer or patch");
    offset += bytesWritten;
  }
}

async function createOutput(path, generate) {
  const file = await open(path, "wx", 0o600);
  try {
    const result = await generate(file);
    await file.close();
    return result;
  } catch (error) {
    await file.close().catch(() => {});
    await unlink(path).catch(() => {});
    throw error;
  }
}

// Boundaries follow the content. A changed or inserted segment stops
// influencing the rolling hash after 32 bytes, letting later chunks match.
async function* readChunks({ file, size }, hash) {
  const input = Buffer.allocUnsafe(1024 * 1024);
  const chunk = Buffer.allocUnsafe(MAX_CHUNK_BYTES);
  let signature = 0;
  let length = 0;
  let chunkOffset = 0;

  for (let offset = 0; offset < size; offset += input.length) {
    const bytes = await readExactly(file, input, Math.min(input.length, size - offset), offset);
    hash.update(bytes);
    let start = 0;
    for (let index = 0; index < bytes.length; index += 1) {
      signature = (signature << 1) + gear[bytes[index]];
      const count = length + index + 1 - start;
      if (count < MIN_CHUNK_BYTES || (count < MAX_CHUNK_BYTES && (signature & CHUNK_MASK) !== 0)) continue;
      bytes.copy(chunk, length, start, index + 1);
      yield { offset: chunkOffset, bytes: chunk.subarray(0, count) };
      chunkOffset += count;
      start = index + 1;
      signature = 0;
      length = 0;
    }
    bytes.copy(chunk, length, start);
    length += bytes.length - start;
  }
  if (length) yield { offset: chunkOffset, bytes: chunk.subarray(0, length) };
}

async function buildPatch(base, target, output, expectedSha256) {
  const baseHash = createHash("sha256");
  const targetHash = createHash("sha256");
  const patchHash = createHash("sha256");
  const baseChunks = new Map();
  let patchBytes = 0;
  let copy = null;
  const write = async (bytes) => {
    await writeAll(output, bytes);
    patchHash.update(bytes);
    patchBytes += bytes.length;
  };
  const writeCopy = async () => {
    if (!copy) return;
    const header = Buffer.allocUnsafe(9);
    header[0] = COPY;
    header.writeUInt32LE(copy.length, 1);
    header.writeUInt32LE(copy.offset, 5);
    await write(header);
    copy = null;
  };
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
  for await (const { offset, bytes } of readChunks(base, baseHash)) {
    const key = digest(bytes);
    if (!baseChunks.has(key)) baseChunks.set(key, offset);
  }

  await write(MAGIC);
  for await (const { bytes } of readChunks(target, targetHash)) {
    const offset = baseChunks.get(digest(bytes));
    if (offset === undefined) {
      await writeCopy();
      const header = Buffer.allocUnsafe(5);
      header[0] = LITERAL;
      header.writeUInt32LE(bytes.length, 1);
      await write(header);
      await write(bytes);
    } else if (copy && copy.offset + copy.length === offset) {
      copy.length += bytes.length;
    } else {
      await writeCopy();
      copy = { offset, length: bytes.length };
    }
  }
  await writeCopy();
  if (targetHash.digest("hex") !== expectedSha256) throw new Error("Target installer SHA-256 differs from the release manifest");
  return { bytes: patchBytes, sha256: patchHash.digest("hex"), baseSha256: baseHash.digest("hex") };
}

/**
 * Rebuild a complete versioned installer. Callers check the downloaded patch
 * hash and base release first. The rebuilt installer is always checked here.
 */
async function applyDesktopPatch({ basePath, patchPath, outputPath, expectedBytes, expectedSha256 }) {
  if (!validSize(expectedBytes) || typeof expectedSha256 !== "string" || !SHA256.test(expectedSha256)) {
    throw new Error("Invalid target installer size or SHA-256");
  }
  const base = await openRegular(basePath);
  let patch;
  try {
    patch = await openRegular(patchPath);
    if (patch.size >= expectedBytes) throw new Error("Patch is not smaller than the target installer");
    const marker = Buffer.alloc(MAGIC.length);
    if (!(await readExactly(patch.file, marker, marker.length, 0)).equals(MAGIC)) throw new Error("Invalid desktop patch header");

    await createOutput(outputPath, async (output) => {
      const hash = createHash("sha256");
      const header = Buffer.allocUnsafe(5);
      const scratch = Buffer.allocUnsafe(MAX_CHUNK_BYTES);
      let patchOffset = MAGIC.length;
      let outputBytes = 0;
      let records = 0;
      const maxRecords = Math.ceil(expectedBytes / MIN_CHUNK_BYTES) + 1;
      while (patchOffset < patch.size) {
        const entry = await readExactly(patch.file, header, 5, patchOffset);
        patchOffset += entry.length;
        const length = entry.readUInt32LE(1);
        if (++records > maxRecords || length < 1 || length > expectedBytes - outputBytes) {
          throw new Error("Desktop patch exceeds its declared size");
        }
        let source;
        let sourceOffset;
        if (entry[0] === COPY) {
          sourceOffset = (await readExactly(patch.file, scratch, 4, patchOffset)).readUInt32LE();
          patchOffset += 4;
          source = base;
        } else if (entry[0] === LITERAL) {
          sourceOffset = patchOffset;
          patchOffset += length;
          source = patch;
        } else {
          throw new Error("Unsupported desktop patch instruction");
        }
        if (length > source.size - sourceOffset) throw new Error("Desktop patch references bytes outside the installer or patch");
        for (let offset = 0; offset < length; offset += scratch.length) {
          const data = await readExactly(source.file, scratch, Math.min(scratch.length, length - offset), sourceOffset + offset);
          await writeAll(output, data);
          hash.update(data);
        }
        outputBytes += length;
      }
      if (outputBytes !== expectedBytes || hash.digest("hex") !== expectedSha256) {
        throw new Error("Reconstructed installer SHA-256 or size mismatch");
      }
      await output.sync();
    });
  } finally {
    await patch?.file.close();
    await base.file.close();
  }
}

async function createDesktopPatch({ basePath, targetPath, outputPath, expectedBytes, expectedSha256 }) {
  if (!validSize(expectedBytes) || typeof expectedSha256 !== "string" || !SHA256.test(expectedSha256)) {
    throw new Error("Invalid target installer size or SHA-256");
  }
  const base = await openRegular(basePath);
  let target;
  try {
    target = await openRegular(targetPath);
    if (target.size !== expectedBytes) throw new Error("Target installer size differs from the release manifest");
    const patch = await createOutput(outputPath, (output) => buildPatch(base, target, output, expectedSha256));
    if (patch.bytes <= expectedBytes * MAX_PATCH_RATIO) return patch;
    await unlink(outputPath);
    return null;
  } finally {
    await target?.file.close();
    await base.file.close();
  }
}

async function main() {
  const { values } = parseArgs({
    options: Object.fromEntries(["manifest", "manifest-out", "output-dir", "from", "platform", "base", "target"]
      .map((name) => [name, { type: "string" }])),
  });
  const { manifest: manifestPath, "manifest-out": manifestOut, "output-dir": outputDir, from, platform, base, target } = values;
  if (![manifestPath, manifestOut, outputDir, from, platform, base, target].every(Boolean)) {
    throw new Error("Usage: node desktop/update-patch.cjs --manifest <input> --manifest-out <output> --output-dir <directory> --from <version> --platform <macos-arm64|windows-x64> --base <installer> --target <installer>");
  }
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const version = manifest?.version;
  if (typeof version !== "string" || !VERSION.test(version) || !VERSION.test(from)
    || !Object.hasOwn(INSTALLER_SUFFIX, platform)) throw new Error("Invalid desktop release version or platform");
  const current = from.split(".").map(Number);
  const next = version.split(".").map(Number);
  const change = next.findIndex((part, index) => part !== current[index]);
  if (![...current, ...next].every(Number.isSafeInteger) || change < 0 || next[change] < current[change]) {
    throw new Error("The patch base version must precede the target version");
  }
  const suffix = INSTALLER_SUFFIX[platform];
  const artifact = `MeteorAgent-Desktop-Beta-${from}-to-${version}-${platform}.patch`;
  const installer = manifest.installers?.[platform];
  const targetName = `MeteorAgent-Desktop-Beta-${version}-${suffix}`;
  if (installer?.artifact !== targetName || basename(target) !== targetName
    || basename(base) !== `MeteorAgent-Desktop-Beta-${from}-${suffix}`) {
    throw new Error("Expected the platform's versioned installer filenames");
  }
  if (manifest.patches?.[platform]?.[from]) throw new Error("This patch is already present in the input manifest");
  const patchPath = join(outputDir, artifact);
  const patch = await createDesktopPatch({
    basePath: base,
    targetPath: target,
    outputPath: patchPath,
    expectedBytes: installer.bytes,
    expectedSha256: installer.sha256,
  });
  try {
    if (patch) {
      manifest.patches ??= {};
      manifest.patches[platform] ??= {};
      manifest.patches[platform][from] = { artifact, ...patch };
    }
    const contents = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
    await createOutput(manifestOut, (output) => writeAll(output, contents));
  } catch (error) {
    if (patch) await unlink(patchPath).catch(() => {});
    throw error;
  }
  process.stdout.write(patch ? `${artifact} (${patch.bytes} bytes)\n` : "No patch saved at least 5% of the installer download.\n");
}

module.exports = { applyDesktopPatch, createDesktopPatch };

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
