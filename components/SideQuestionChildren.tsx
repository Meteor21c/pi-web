"use client";

import { useI18n } from "@/hooks/useI18n";
import type { SessionInfo } from "@/lib/types";

export const SIDE_QUESTION_HEADING_HEIGHT = 26;
export const SIDE_QUESTION_ROW_HEIGHT = 32;

interface Props {
  parentId: string;
  sessions: SessionInfo[];
  expanded: boolean;
  activeId?: string;
  runningSessionIds: ReadonlySet<string>;
  legacyIds: ReadonlySet<string>;
  onExpand: () => void;
  onOpen: (id: string) => void;
  onMenu?: (session: SessionInfo, x: number, y: number) => void;
}

export function SideQuestionChildren({ parentId, sessions, expanded, activeId, runningSessionIds, legacyIds, onExpand, onOpen, onMenu }: Props) {
  const { t } = useI18n();
  const listId = `side-questions-${parentId}`;
  return <div className="ml-6 mr-3 border-l border-border pl-2">
    <button type="button" className="flex w-full items-center gap-1 rounded-md px-2 text-start text-[11px] text-text-muted hover:bg-bg-hover"
      style={{ height: SIDE_QUESTION_HEADING_HEIGHT }} aria-expanded={expanded} aria-controls={listId} onClick={onExpand}>
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
        aria-hidden="true" className={expanded ? "rotate-90" : ""}><path d="m9 5 7 7-7 7" /></svg>
      {t("chat.sideQuestionGroup", { count: sessions.length })}
    </button>
    {expanded && <div id={listId}>
      {sessions.map((session) => {
        const title = session.relation?.kind === "side-question" && !legacyIds.has(session.id) ? session.name : undefined;
        const label = title ?? t("chat.sideQuestionTab");
        return <div key={session.id} className={`group flex min-w-0 items-center rounded-md hover:bg-bg-hover${activeId === session.id ? " bg-bg-selected" : ""}`}
          style={{ height: SIDE_QUESTION_ROW_HEIGHT }} onContextMenu={onMenu ? (event) => {
            event.preventDefault();
            onMenu(session, event.clientX, event.clientY);
          } : undefined}>
          <button type="button" title={label} className="min-w-0 flex-1 truncate px-2 text-start text-xs"
            aria-current={activeId === session.id} onClick={() => onOpen(session.id)}>
            {runningSessionIds.has(session.id) && <span className="mr-1 inline-block size-2 animate-spin rounded-full border border-accent border-r-transparent" aria-hidden="true" />}
            {label}
          </button>
          {onMenu && <button type="button" className="shrink-0 px-2 text-text-muted opacity-0 group-hover:opacity-100 focus:opacity-100"
            aria-label={t("chat.sideQuestionActions")} onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              onMenu(session, rect.right, rect.bottom);
            }}>⋯</button>}
        </div>;
      })}
    </div>}
  </div>;
}
