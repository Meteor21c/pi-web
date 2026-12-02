"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import type { NamedProject, ProjectLifecycleAction, ProjectSnapshot } from "@/lib/projects";
import { groupSideQuestions } from "@/lib/session-side-question";
import { skillExpansionToCommand } from "@/lib/slash-display";
import type { SessionInfo } from "@/lib/types";
import { ConfigButton, ConfigPanelShell } from "./SettingsUi";

export interface SessionMenuTarget {
  session: SessionInfo;
  x: number;
  y: number;
}

export function storedSessionTitle(session: SessionInfo): string {
  return session.name || (skillExpansionToCommand(session.firstMessage) ?? session.firstMessage).slice(0, 50) || session.id.slice(0, 12);
}

export function EllipsisIcon() {
  return <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3" cy="8" r="1.2" /><circle cx="8" cy="8" r="1.2" /><circle cx="13" cy="8" r="1.2" /></svg>;
}

export function ArchivedIcon() {
  return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true"><path d="M2 2.5h12v3H2Zm1 3h10V13H3Zm3 3h4" /></svg>;
}

export function DesktopSessionMenu({ target, archived, running, onClose, onAction, onCopy }: {
  target: SessionMenuTarget;
  archived: boolean;
  running: boolean;
  onClose: () => void;
  onAction: (action: ProjectLifecycleAction) => void;
  onCopy: () => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const focus = document.activeElement;
    ref.current?.querySelector("button")?.focus({ preventScroll: true });
    const onPointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !ref.current?.contains(event.target)) onClose();
    };
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      if (focus instanceof HTMLElement && focus.isConnected && document.activeElement === document.body) focus.focus({ preventScroll: true });
    };
  }, [onClose, target]);
  const itemClass = "block w-full rounded-md px-3 py-2 text-left text-xs hover:bg-bg-hover focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-40";
  return createPortal(<div role="menu" aria-label={t("projects.chatActions")} ref={ref}
    className="fixed z-[500] w-44 rounded-xl border border-border bg-bg-panel p-1 shadow-xl"
    style={{ left: Math.max(4, Math.min(target.x, window.innerWidth - 180)), top: Math.max(4, Math.min(target.y, window.innerHeight - 107)) }}
    onKeyDown={(event) => {
      if (event.key === "Escape") { event.stopPropagation(); onClose(); }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const items = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        items[(index + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
      }
    }}>
    <button type="button" role="menuitem" className={itemClass} onClick={onCopy}>{t("projects.copyChatLink")}</button>
    <button type="button" role="menuitem" className={itemClass} disabled={running} onClick={() => onAction(archived ? "restore-session" : "archive-session")}>
      {t(archived ? "projects.restoreChat" : "projects.archiveChat")}
    </button>
    <button type="button" role="menuitem" className={`${itemClass} text-red-500`} disabled={running} onClick={() => onAction("delete-session")}>{t("projects.deletePermanently")}</button>
  </div>, document.body);
}

interface ArchiveGroup {
  project: NamedProject | null;
  wholeProject: boolean;
  sessions: SessionInfo[];
}

export function DesktopArchive({ snapshot, sessions, selectedId, onSelect, onMenu, onRestoreProject }: {
  snapshot: ProjectSnapshot;
  sessions: SessionInfo[];
  selectedId: string | null;
  onSelect: (session: SessionInfo) => void;
  onMenu: (target: SessionMenuTarget) => void;
  onRestoreProject: (project: NamedProject) => void;
}) {
  const { t } = useI18n();
  const groups = new Map<string | null, ArchiveGroup>();
  for (const project of snapshot.archivedProjects ?? []) groups.set(project.id, { project, wholeProject: true, sessions: [] });
  const indexed = new Map(sessions.map((session) => [session.id, session]));
  for (const [id, archived] of Object.entries(snapshot.archivedSessions ?? {})) {
    const session = indexed.get(id);
    if (!session || (session.relation?.kind === "subagent" && snapshot.archivedSessions?.[session.relation.parentSessionId])) continue;
    const key = archived.project?.id ?? null;
    const project = snapshot.projects.find((entry) => entry.id === key) ?? archived.project;
    const group = groups.get(key) ?? { project, wholeProject: false, sessions: [] };
    group.sessions.push(session);
    groups.set(key, group);
  }
  if (!groups.size) return <p className="px-3 py-4 text-xs text-text-muted">{t("projects.archiveEmpty")}</p>;
  const renderSession = (session: SessionInfo) => <div
    className={`flex min-w-0 items-center gap-1 rounded-md ${selectedId === session.id ? "bg-bg-selected" : "hover:bg-bg-hover"}`}
    onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); onMenu({ session, x: event.clientX, y: event.clientY }); }}>
    <button type="button" className="min-w-0 flex-1 truncate px-2 py-2 text-left text-xs text-text" title={storedSessionTitle(session)} onClick={() => onSelect(session)}>{storedSessionTitle(session)}</button>
    <button type="button" aria-label={t("projects.chatActions")} className="grid size-7 shrink-0 place-items-center rounded text-text-muted hover:bg-bg-selected" onClick={(event) => {
      const rect = event.currentTarget.getBoundingClientRect();
      onMenu({ session, x: rect.right - 176, y: rect.bottom + 4 });
    }}><EllipsisIcon /></button>
  </div>;
  return <div className="min-h-20 flex-1 overflow-y-auto px-2 py-1">
    {[...groups.entries()].map(([id, group]) => {
      const sessions = group.sessions.sort((a, b) => b.modified.localeCompare(a.modified));
      const { children, nestedIds } = groupSideQuestions(sessions, new Set());
      return <details key={id ?? "standalone"} open className="mb-1 rounded-lg border border-border px-1 pb-1">
      <summary className="cursor-pointer truncate px-2 py-2 text-xs font-semibold text-text-muted" title={group.project?.name}>{group.project?.name ?? t("projects.standalone")}</summary>
      {group.wholeProject && group.project && <button type="button" className="ml-1 rounded px-2 py-1 text-xs text-accent hover:bg-bg-hover" onClick={() => onRestoreProject(group.project!)}>{t("projects.restoreProject")}</button>}
      {sessions.filter(({ id }) => !nestedIds.has(id)).map((session) => <div key={session.id}>
        {renderSession(session)}
        {children.has(session.id) && <details className="ml-3 border-l border-border pl-2 text-text-muted">
          <summary className="cursor-pointer px-2 py-1 text-[11px]">{t("chat.sideQuestionGroup", { count: children.get(session.id)!.length })}</summary>
          {children.get(session.id)!.map((child) => <div key={child.id}>{renderSession(child)}</div>)}
        </details>}
      </div>)}
      </details>;
    })}
  </div>;
}

export function ProjectDeleteDialog({ project, name, busy, error, onClose, onConfirm }: {
  project: boolean;
  name: string;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  const confirmation = project ? "projects.deleteProjectConfirm" : "projects.deleteChatConfirm";
  const buttons: ReactNode = <>
    <ConfigButton disabled={busy} onClick={onClose}>{t("i18n.cancel")}</ConfigButton>
    <button type="button" disabled={busy} className="rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50" onClick={onConfirm}>{t("projects.deletePermanently")}</button>
  </>;
  return createPortal(<ConfigPanelShell title={t(project ? "projects.deleteProject" : "projects.deletePermanently")} embedded={false} onClose={onClose} closeLabel={t("i18n.close")} width={420} height="auto">
    <div className="flex flex-col gap-4 p-4 text-sm text-text" onKeyDown={(event) => { if (event.key === "Escape" && !busy) onClose(); }}>
      <p className="break-words">{t(confirmation, { name })}</p>
      {error && <p role="alert" className="text-xs text-red-500">{error}</p>}
      <div className="flex justify-end gap-2">{buttons}</div>
    </div>
  </ConfigPanelShell>, document.body);
}
