export interface DesktopSessionStorage {
  directory: string;
  pending: string | null;
  issue: "inside-app" | "inside-project" | "not-empty" | "unavailable" | "unsupported-entry" | "copy-failed" | null;
}

declare global {
  interface Window {
    piDesktop?: {
      selectDirectory: () => Promise<string | null>;
      getSessionStorage?: () => Promise<DesktopSessionStorage>;
      chooseSessionStorage?: () => Promise<DesktopSessionStorage | null>;
      cancelSessionStorage?: () => Promise<DesktopSessionStorage | null>;
    };
  }
}
