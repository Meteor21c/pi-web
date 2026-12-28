import desktopManifest from "../desktop/update-manifest.cjs";

const { parseStableVersion, parseDesktopInstaller } = desktopManifest;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const MAX_UPDATE_BYTES = 512 * 1024 * 1024;
export const { desktopManifestUrl, isNewerStableVersion } = desktopManifest;

export type DesktopUpdatePlatform = "macos-arm64" | "windows-x64";

export interface AppUpdateManifest {
  version: string;
  artifact: string;
  sha256: string;
  bytes: number;
  releaseNotes: string[];
  publishedAt?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function getMeteorAgentReleaseUrl(version: string): string | null {
  if (!parseStableVersion(version)) return null;
  return "https://meteor21c.fun/agent/";
}

function readReleaseInfo(value: Record<string, unknown>) {
  const releaseNotes = Array.isArray(value.releaseNotes)
    ? value.releaseNotes
      .filter((note): note is string => typeof note === "string")
      .map((note) => note.trim())
      .filter(Boolean)
      .slice(0, 20)
      .map((note) => note.slice(0, 300))
    : [];
  const publishedAt = typeof value.publishedAt === "string" && Number.isFinite(Date.parse(value.publishedAt))
    ? value.publishedAt
    : undefined;
  return { releaseNotes, ...(publishedAt ? { publishedAt } : {}) };
}

export function parseDesktopUpdateManifest(value: unknown, platform: DesktopUpdatePlatform) {
  if (!isRecord(value)) return null;
  const installer = parseDesktopInstaller(value, platform);
  if (!installer) return null;
  return {
    version: installer.version,
    releaseUrl: installer.url,
    bytes: installer.bytes,
    automatic: installer.automatic,
    ...readReleaseInfo(value),
  };
}

/** Validate every field used by the privileged updater before constructing a URL. */
export function parseAppUpdateManifest(value: unknown): AppUpdateManifest | null {
  if (!isRecord(value) || typeof value.version !== "string" || !parseStableVersion(value.version)) return null;
  const expectedArtifact = `meteor21c-webagent-${value.version}.tgz`;
  if (value.artifact !== expectedArtifact) return null;
  if (typeof value.sha256 !== "string" || !SHA256_PATTERN.test(value.sha256)) return null;
  if (typeof value.bytes !== "number" || !Number.isSafeInteger(value.bytes) || value.bytes <= 0 || value.bytes > MAX_UPDATE_BYTES) return null;
  return {
    version: value.version,
    artifact: expectedArtifact,
    sha256: value.sha256,
    bytes: value.bytes,
    ...readReleaseInfo(value),
  };
}
