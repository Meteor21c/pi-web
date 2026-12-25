"use client";

import { memo, useMemo, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { useFoldInPlace } from "@/hooks/useFoldInPlace";
import { copyText } from "@/lib/clipboard";
import { countPatchChanges, parseUnifiedPatch, type SplitDiffFile } from "@/lib/patch";
import { CodeBlock } from "./MermaidBlock";

interface DiffCodeBlockProps {
  code: string;
  lang: string;
  isStreaming?: boolean;
}

function fileDisplayName(file: SplitDiffFile): string | null {
  if (file.newPath && file.oldPath && file.newPath !== file.oldPath) {
    return `${file.oldPath} → ${file.newPath}`;
  }
  return file.newPath ?? file.oldPath ?? null;
}

/**
 * Renders fenced ```diff / ```patch blocks as structured colored patches with
 * line numbers, file headers, +/- counts, a raw-text fallback toggle, and a
 * sticky fold-in-place header.
 */
export const DiffCodeBlock = memo(function DiffCodeBlock({ code, lang, isStreaming }: DiffCodeBlockProps) {
  const { t } = useI18n();
  const [rawMode, setRawMode] = useState(false);
  const [copied, setCopied] = useState(false);
  const parsed = useMemo(() => (isStreaming ? null : parseUnifiedPatch(code)), [code, isStreaming]);

  const totalRows = useMemo(
    () => (parsed ? parsed.reduce((sum, file) => sum + file.rows.length, 0) : 0),
    [parsed],
  );
  const collapsible = totalRows > 24;
  const [expanded, setExpanded] = useState(!collapsible);
  const { ref: headerRef, holdPlace } = useFoldInPlace<HTMLDivElement>(expanded);

  if (!parsed || rawMode) {
    return (
      <CodeBlock
        code={code}
        lang={lang || "diff"}
        isStreaming={isStreaming}
        headerAction={parsed ? (
          <button
            type="button"
            className="markdown-code-action"
            onClick={() => setRawMode(false)}
          >
            {t("diff.viewPatch")}
          </button>
        ) : undefined}
      />
    );
  }

  const { added, removed } = countPatchChanges(parsed);
  const singleTitle = parsed.length === 1 ? fileDisplayName(parsed[0]) : null;
  const visible = !collapsible || expanded;

  const toggleExpanded = () => {
    if (expanded) holdPlace();
    setExpanded((value) => !value);
  };

  return (
    <div className={["markdown-code-block", "markdown-diff-block", !visible ? "is-collapsed" : ""].filter(Boolean).join(" ")}>
      <div ref={headerRef} className="markdown-code-header">
        <span className="markdown-code-summary">
          {collapsible ? (
            <button
              type="button"
              onClick={toggleExpanded}
              className="markdown-code-lang-button"
              aria-expanded={expanded}
            >
              <span className="markdown-code-lang">{singleTitle ?? "diff"}</span>
            </button>
          ) : (
            <span className="markdown-code-lang">{singleTitle ?? "diff"}</span>
          )}
          <span className="markdown-diff-stats">
            {added > 0 && <span className="markdown-diff-stat-add">+{added}</span>}
            {removed > 0 && <span className="markdown-diff-stat-del">-{removed}</span>}
          </span>
        </span>
        <div className="markdown-code-actions">
          <button type="button" className="markdown-code-action" onClick={() => setRawMode(true)}>
            {t("diff.viewRaw")}
          </button>
          <button
            type="button"
            className="markdown-code-action"
            onClick={() => {
              copyText(code).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              });
            }}
          >
            {copied ? t("i18n.copied") : t("i18n.copy")}
          </button>
          {collapsible && (
            <button
              type="button"
              onClick={toggleExpanded}
              className="markdown-code-action markdown-code-toggle"
              aria-expanded={expanded}
            >
              {expanded ? t("i18n.collapse") : t("i18n.expand")}
              <svg
                width="10"
                height="10"
                viewBox="0 0 10 10"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                className={expanded ? "is-expanded" : undefined}
              >
                <polyline points="2 3.5 5 6.5 8 3.5" />
              </svg>
            </button>
          )}
        </div>
      </div>

      {visible && (
        <div className="markdown-diff-body">
          {parsed.map((file, fileIdx) => {
            const title = parsed.length > 1 ? fileDisplayName(file) : null;
            return (
              <div key={`${title ?? "file"}-${fileIdx}`} className="markdown-diff-file">
                {title && <div className="markdown-diff-file-header">{title}</div>}
                {file.rows.map((row, rowIdx) => {
                  if (row.type === "hunk") {
                    return (
                      <div key={rowIdx} className="markdown-diff-hunk">
                        {row.text}
                      </div>
                    );
                  }
                  const rowsToRender: Array<{ kind: "context" | "removed" | "added"; oldNo: number | null; newNo: number | null; text: string }> = [];
                  if (row.left.type === "context") {
                    rowsToRender.push({ kind: "context", oldNo: row.left.lineNo, newNo: row.right.lineNo, text: row.left.text });
                  } else {
                    if (row.left.type === "removed") {
                      rowsToRender.push({ kind: "removed", oldNo: row.left.lineNo, newNo: null, text: row.left.text });
                    }
                    if (row.right.type === "added") {
                      rowsToRender.push({ kind: "added", oldNo: null, newNo: row.right.lineNo, text: row.right.text });
                    }
                  }
                  return rowsToRender.map((line, subIdx) => (
                    <div
                      key={`${rowIdx}-${subIdx}`}
                      className={`markdown-diff-line is-${line.kind}`}
                    >
                      <span className="markdown-diff-lineno">{line.oldNo ?? ""}</span>
                      <span className="markdown-diff-lineno">{line.newNo ?? ""}</span>
                      <span className="markdown-diff-sign">
                        {line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " "}
                      </span>
                      <span className="markdown-diff-code">{line.text || "\u00a0"}</span>
                    </div>
                  ));
                })}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});
