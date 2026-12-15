"use client";

import { useEffect, useRef } from "react";
import { useI18n } from "@/hooks/useI18n";
import styles from "./WebMaintenanceNotice.module.css";

export function WebMaintenanceNotice() {
  const { t, locale } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);

  // Stay outside the login/session lifecycle. Dismissal lasts for this page only.
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    dialog.querySelector("h2")?.focus({ preventScroll: true });
    return () => dialog.close();
  }, []);

  return (
    <dialog ref={ref} className={styles.notice} aria-labelledby="web-notice-title" aria-describedby="web-notice-reason web-notice-action">
      <h2 id="web-notice-title" tabIndex={-1}>{t("webNotice.title")}</h2>
      <p id="web-notice-reason">{t("webNotice.reason")}</p>
      <p id="web-notice-action"><strong>{t("webNotice.backup")}</strong>{locale === "en" ? " " : ""}{t("webNotice.switch")}</p>
      <details>
        <summary>{t("webNotice.how")}</summary>
        <p>{t("webNotice.export", { info: t("session.title"), export: t("session.exportHtml") })}</p>
        <p>{t("webNotice.copy")}</p>
        <ul>
          <li>Windows <code>%USERPROFILE%\.pi\agent\sessions</code></li>
          <li>macOS / Linux <code>~/.pi/agent/sessions</code></li>
        </ul>
        <p>{t("webNotice.files")}</p>
      </details>
      <p className={styles.thanks}>{t("webNotice.thanks")}</p>
      <div className={styles.actions}>
        <button type="button" onClick={() => ref.current?.close()}>{t("webNotice.continue")}</button>
        <a href="https://dl.meteor21c.fun/#desktop-download-title" target="_blank" rel="noopener noreferrer">
          {t("webNotice.download")}
          <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M4 12 12 4M4.5 4H12v7.5" />
          </svg>
        </a>
      </div>
    </dialog>
  );
}
