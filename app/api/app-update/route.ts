import { NextResponse } from "next/server";
import type { AppUpdateResponse } from "@/lib/api-types";
import { desktopManifestUrl, getMeteorAgentReleaseUrl, isNewerStableVersion, parseAppUpdateManifest, parseDesktopUpdateManifest } from "@/lib/app-update";
import { automaticAppUpdateSupported } from "@/lib/app-update-manager";
import packageJson from "@/package.json";

export const dynamic = "force-dynamic";

const CURRENT_VERSION = process.env.NEXT_PUBLIC_APP_VERSION ?? packageJson.version;
const NPM_LATEST_URL = "https://dl.meteor21c.fun/webagent/latest.json";
const CACHE_TTL_MS = 30 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5_000;
const SKIP_VERSION_CHECK = process.env.PI_WEB_SKIP_VERSION_CHECK === "1";

interface AppUpdateCache {
  value?: AppUpdateResponse;
  expiresAt: number;
  inFlight?: Promise<AppUpdateResponse>;
}

declare global {
  var __meteorAgentAppUpdateCache: AppUpdateCache | undefined;
}

function getCache(): AppUpdateCache {
  return globalThis.__meteorAgentAppUpdateCache ??= { expiresAt: 0 };
}

async function fetchLatestVersion(): Promise<AppUpdateResponse> {
  const platform = process.env.METEORAGENT_DESKTOP_PLATFORM;
  const desktop = platform === "macos-arm64" || platform === "windows-x64";
  const response = await fetch(desktop ? desktopManifestUrl : NPM_LATEST_URL, {
    cache: "no-store",
    headers: {
      Accept: "application/json",
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Update server returned HTTP ${response.status}`);

  const data: unknown = await response.json();
  const manifest = desktop ? parseDesktopUpdateManifest(data, platform) : parseAppUpdateManifest(data);
  if (!manifest) throw new Error("Update server returned an invalid manifest");
  const latestVersion = manifest.version;
  const releaseUrl = "releaseUrl" in manifest ? manifest.releaseUrl : getMeteorAgentReleaseUrl(latestVersion);
  if (!releaseUrl) throw new Error("Update server returned an invalid version");

  return {
    currentVersion: CURRENT_VERSION,
    latestVersion,
    updateAvailable: isNewerStableVersion(latestVersion, CURRENT_VERSION),
    releaseUrl,
    releaseNotes: manifest.releaseNotes,
    downloadBytes: manifest.bytes,
    publishedAt: manifest.publishedAt,
    automaticUpdateSupported: "automatic" in manifest ? manifest.automatic : automaticAppUpdateSupported(),
    ...(desktop ? { desktop: true } : {}),
  };
}

async function loadUpdateStatus(forceRefresh = false): Promise<AppUpdateResponse> {
  const cache = getCache();
  if (forceRefresh) {
    const value = await fetchLatestVersion();
    cache.value = value;
    cache.expiresAt = Date.now() + CACHE_TTL_MS;
    return value;
  }
  if (cache.value && cache.expiresAt > Date.now()) return cache.value;
  if (!cache.inFlight) {
    cache.inFlight = fetchLatestVersion().then((value) => {
      cache.value = value;
      cache.expiresAt = Date.now() + CACHE_TTL_MS;
      return value;
    }).finally(() => {
      cache.inFlight = undefined;
    });
  }

  try {
    return await cache.inFlight;
  } catch (error) {
    if (cache.value) return cache.value;
    throw error;
  }
}

export async function GET(request: Request) {
  if (SKIP_VERSION_CHECK) {
    return NextResponse.json({
      currentVersion: CURRENT_VERSION,
      latestVersion: CURRENT_VERSION,
      updateAvailable: false,
      releaseUrl: "",
      releaseNotes: [],
      automaticUpdateSupported: false,
    } satisfies AppUpdateResponse, { headers: { "Cache-Control": "no-store" } });
  }
  try {
    const forceRefresh = new URL(request.url).searchParams.get("refresh") === "1";
    return NextResponse.json(await loadUpdateStatus(forceRefresh), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 502, headers: { "Cache-Control": "no-store" } },
    );
  }
}
