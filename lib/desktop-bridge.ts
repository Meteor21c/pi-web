import type { AppUpdateInstallStatus } from "./api-types";

export interface DesktopSessionStorage {
  directory: string;
  pending: string | null;
  issue: "inside-app" | "inside-project" | "not-empty" | "unavailable" | "unsupported-entry" | "copy-failed" | null;
}

export interface DesktopUpdateInstallStatus extends AppUpdateInstallStatus {
  downloadKind?: "patch" | "full";
  errorCode?: "busy" | "stale" | "network" | "integrity" | "install" | "rolled-back" | "unavailable";
}

export interface DesktopClipboardFile {
  name: string;
  type: string;
  data: Uint8Array;
}

export interface DesktopClipboardFilesResult {
  files: DesktopClipboardFile[];
  skippedDirectories: number;
  skippedTooLarge: number;
  skippedUnavailable: number;
  truncatedCount: number;
}

declare global {
  interface Window {
    piDesktop?: {
      selectDirectory: () => Promise<string | null>;
      getSessionStorage?: () => Promise<DesktopSessionStorage>;
      chooseSessionStorage?: () => Promise<DesktopSessionStorage | null>;
      cancelSessionStorage?: () => Promise<DesktopSessionStorage | null>;
      getDesktopUpdateStatus?: () => Promise<DesktopUpdateInstallStatus>;
      startDesktopUpdate?: (version: string) => Promise<DesktopUpdateInstallStatus>;
      hasClipboardFiles?: () => boolean;
      readClipboardFiles?: () => Promise<DesktopClipboardFilesResult>;
    };
  }
}
