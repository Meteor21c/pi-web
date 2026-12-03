interface DesktopInstaller {
  artifact: string;
  url: string;
  bytes: number;
  sha256: string;
  version: string;
  automatic: boolean;
}

declare const desktopManifest: {
  desktopManifestUrl: string;
  parseStableVersion(version: unknown): [number, number, number] | null;
  isNewerStableVersion(candidate: string, current: string): boolean;
  parseDesktopInstaller(value: unknown, platform: string): DesktopInstaller | null;
  parseDesktopPatch(value: unknown, platform: string, currentVersion: string, installer: DesktopInstaller):
    (Omit<DesktopInstaller, "version" | "automatic"> & { baseSha256: string }) | null;
};

export = desktopManifest;
