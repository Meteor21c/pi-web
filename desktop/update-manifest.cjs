"use strict";

const desktopBase = "https://dl.meteor21c.fun/desktop/";
const maximumInstallerBytes = 2 * 1024 * 1024 * 1024;
const sha256Pattern = /^[a-f0-9]{64}$/;

function parseStableVersion(version) {
  if (typeof version !== "string") return null;
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match || match[0] !== version) return null;
  const parts = match.slice(1).map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
}

function isNewerStableVersion(candidate, current) {
  const next = parseStableVersion(candidate);
  const previous = parseStableVersion(current);
  if (!next || !previous) return false;
  for (let index = 0; index < next.length; index += 1) {
    if (next[index] !== previous[index]) return next[index] > previous[index];
  }
  return false;
}

function validateDownload(value, artifact, version, limit) {
  if (value?.artifact !== artifact || typeof value.sha256 !== "string" || !sha256Pattern.test(value.sha256)
    || !Number.isSafeInteger(value.bytes) || value.bytes <= 0 || value.bytes >= limit) return null;
  return { artifact, url: `${desktopBase}${version}/${artifact}`, bytes: value.bytes, sha256: value.sha256 };
}

function parseDesktopInstaller(value, platform) {
  if (!parseStableVersion(value?.version)) return null;
  const suffix = platform === "macos-arm64" ? "macOS-arm64.dmg"
    : platform === "windows-x64" ? "Windows-x64-Setup.exe" : null;
  if (!suffix) return null;
  const { version } = value;
  const artifact = `MeteorAgent-Desktop-Beta-${version}-${suffix}`;
  const installer = validateDownload(value.installers?.[platform], artifact, version, maximumInstallerBytes);
  return installer && { ...installer, version, automatic: value.desktopUpdaterProtocol === 1 };
}

function parseDesktopPatch(value, platform, currentVersion, installer) {
  if (!isNewerStableVersion(installer.version, currentVersion)) return null;
  const candidate = value.patches?.[platform]?.[currentVersion];
  const artifact = `MeteorAgent-Desktop-Beta-${currentVersion}-to-${installer.version}-${platform}.patch`;
  const patch = validateDownload(candidate, artifact, installer.version, installer.bytes);
  if (!patch || typeof candidate.baseSha256 !== "string" || !sha256Pattern.test(candidate.baseSha256)) return null;
  return { ...patch, baseSha256: candidate.baseSha256 };
}

module.exports = {
  desktopManifestUrl: `${desktopBase}latest.json`,
  parseStableVersion,
  isNewerStableVersion,
  parseDesktopInstaller,
  parseDesktopPatch,
};
