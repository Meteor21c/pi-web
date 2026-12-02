"use client";

import { useEffect, useState } from "react";
import type { DesktopSessionStorage } from "@/lib/desktop-bridge";
import { useI18n } from "@/hooks/useI18n";
import { ConfigButton } from "./SettingsUi";

export function DesktopSessionStorageSettings() {
  const { t } = useI18n();
  const [storage, setStorage] = useState<DesktopSessionStorage | null>(null);
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState<DesktopSessionStorage["issue"]>(null);

  useEffect(() => {
    let current = true;
    void window.piDesktop?.getSessionStorage?.().then((value) => {
      if (current) setStorage(value);
    }).catch(() => {
      if (current) setIssue("unavailable");
    });
    return () => { current = false; };
  }, []);

  if (!storage && !issue) return null;

  const change = async (cancel: boolean) => {
    setBusy(true);
    setIssue(null);
    try {
      const bridge = window.piDesktop;
      const next = cancel ? await bridge?.cancelSessionStorage?.() : await bridge?.chooseSessionStorage?.();
      if (next) setStorage(next);
    } catch {
      setIssue("unavailable");
    } finally {
      setBusy(false);
    }
  };

  const error = issue ?? storage?.issue;
  const errorKey = error === "unavailable" || error === "copy-failed"
    ? "settings.desktopSessionStorageFailed" : `settings.desktopSessionStorageIssue.${error}`;
  return (
    <section className="settings-general-section">
      <h3 className="settings-general-heading">{t("settings.desktopSessionStorage")}</h3>
      <p className="settings-general-description">{t("settings.desktopSessionStorageHelp")}</p>
      {storage && (
        <div className="settings-shell-option">
          <code style={{ minWidth: 0, overflowWrap: "anywhere" }} title={storage.directory}>{storage.directory}</code>
          <ConfigButton variant="secondary" size="small" disabled={busy} onClick={() => void change(Boolean(storage.pending))}>
            {t(storage.pending ? "settings.desktopSessionStorageCancel" : "settings.desktopSessionStorageChoose")}
          </ConfigButton>
        </div>
      )}
      {storage?.pending && <p role="status" className="settings-general-description" style={{ overflowWrap: "anywhere" }}>
        {t("settings.desktopSessionStoragePending", { directory: storage.pending })}
      </p>}
      {error && <p role="alert" className="settings-general-error">
        {t(errorKey)}
      </p>}
    </section>
  );
}
