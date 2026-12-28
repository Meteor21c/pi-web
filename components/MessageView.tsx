"use client";

import { memo, useState, useRef, useEffect, useMemo } from "react";
import { MarkdownBody } from "./MarkdownBody";
import { ImagePreview } from "./ImagePreview";
import { PluginToolCard } from "./PluginToolCard";
import { useWebCardHost } from "./web-card-context";
import { ThinkingIcon } from "./ThinkingIcon";
import { copyText } from "@/lib/clipboard";
import { useI18n } from "@/hooks/useI18n";
import { useFoldInPlace } from "@/hooks/useFoldInPlace";
import { parseCompactionSummary } from "@/lib/compaction-summary";
import { getAssistantErrorMessage, getUserMessageDisplay, isEmptyThinkingBlock, isMalformedAssistantToolText, isRelayConnectTimeoutError, isTruncatedResponseError } from "@/lib/message-display";
import { parseUnifiedPatch, type SplitDiffCell } from "@/lib/patch";
import { isEditToolName } from "@/lib/tool-names";
import {
  CODEMODE_TOOL_NAME,
  codemodeCalls,
  codemodeScript,
  formatCodemodeCost,
  formatCodemodeDuration,
  stripCodemodeHeader,
} from "@/lib/codemode-view";
import { USER_QUESTION_TOOL, type UserQuestionResult } from "@/lib/user-questions";
import { TurnWrittenFiles } from "./TurnWrittenFiles";
import type { WrittenFile } from "@/lib/turn-written-files";
import { skillExpansionToCommand } from "@/lib/slash-display";
import type { SubagentToolDetails } from "@/lib/subagent-extension";
import { getSubagentDisplayName, SUBAGENT_NOTIFICATION_TYPE } from "@/lib/subagent-display";
import { formatUsdPrecise } from "@/lib/currency-format";
import { isRelayProviderId } from "@/lib/relay-config";
import type { TurnRelayBilling } from "@/lib/turn-relay-billing";
import { resolveLocalFileHref, resolveLocalFilePath } from "@/lib/file-links";
import { getFileApiUrl, getFileName } from "@/lib/file-paths";
import { appendFileAttachmentPaths } from "@/lib/file-attachments";
import { appendImageAttachmentPaths } from "@/lib/file-fuzzy";
import { useFileContextMenu } from "@/hooks/useFileContextMenu";
import { getFileIcon } from "./FileIcons";
import type {
  AgentMessage,
  AgentUsage,
  UserMessage,
  AssistantMessage,
  CustomMessage,
  ToolResultMessage,
  BashExecutionMessage,
  AssistantContentBlock,
  TextContent,
  ImageContent,
  ToolCallContent,
  ThinkingContent,
} from "@/lib/types";

// CJK chars ~1 token each (GLM/DeepSeek/GPT-o200k); other chars ~4 chars/token.
const CJK_PATTERN = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{2fa1f}\uac00-\ud7af]/u;
function estimateTokens(text: string): number {
  let cjk = 0;
  let rest = 0;
  for (const ch of text) {
    if (CJK_PATTERN.test(ch)) cjk++;
    else rest++;
  }
  return cjk + rest / 4;
}

interface TokenEstimateCacheEntry {
  text: string;
  tokens: number;
}

export function getTokenEstimateText(block: AssistantContentBlock): string | null {
  if (block.type === "text") return block.text;
  if (block.type === "thinking") return block.thinking;
  if (block.type === "toolCall") return block.rawInput ?? JSON.stringify(block.input ?? {}) ?? "";
  return null;
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

function estimateUpdatedTokens(previous: TokenEstimateCacheEntry | undefined, text: string): number {
  if (!previous || !text.startsWith(previous.text)) return estimateTokens(text);

  let baseTokens = previous.tokens;
  let suffixStart = previous.text.length;
  // A streamed delta can complete a surrogate pair that was counted as two
  // non-CJK code points in the previous update.
  if (
    suffixStart > 0
    && suffixStart < text.length
    && isHighSurrogate(previous.text.charCodeAt(suffixStart - 1))
    && isLowSurrogate(text.charCodeAt(suffixStart))
  ) {
    baseTokens -= 1 / 4;
    suffixStart--;
  }
  return baseTokens + estimateTokens(text.slice(suffixStart));
}

const MAX_THINKING_CACHE_ENTRIES = 100;
const thinkingContentCache = new Map<string, Promise<string>>();

// Messages larger than this skip markdown rendering entirely. react-markdown +
// KaTeX + syntax highlighting on multi-hundred-KB payloads (e.g. pasted HAR or
// log dumps) freezes the browser main thread.
const MAX_MARKDOWN_CHARS = 100_000;

function formatMessageBytes(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)} MB`;
  if (n >= 1_000) return `${Math.round(n / 1_000)} KB`;
  return `${n} B`;
}

/**
 * MarkdownBody with an oversized-content guard: huge messages render as a
 * click-to-reveal plain-text <pre> instead of running the markdown pipeline.
 */
function SafeMarkdownBody({ children, className, ...props }: React.ComponentProps<typeof MarkdownBody>) {
  const { t } = useI18n();
  const [showRaw, setShowRaw] = useState(false);

  if (children.length <= MAX_MARKDOWN_CHARS) {
    return <MarkdownBody className={className} {...props}>{children}</MarkdownBody>;
  }
  if (!showRaw) {
    return (
      <button
        onClick={() => setShowRaw(true)}
        style={{
          display: "block",
          width: "100%",
          margin: "4px 0",
          padding: "7px 10px",
          border: "1px solid var(--border)",
          borderRadius: 6,
          background: "var(--bg-panel)",
          color: "var(--text-muted)",
          cursor: "pointer",
          fontSize: 12,
          textAlign: "left",
        }}
      >
        ⚠ {t("i18n.largeMessageReveal", { size: formatMessageBytes(children.length) })}
      </button>
    );
  }
  return (
    <div className={className} style={{ maxHeight: 420, overflow: "auto", fontSize: "calc(12px + var(--chat-font-size-offset, 0px))", lineHeight: 1.5 }}>
      <pre
        style={{
          margin: 0,
          padding: "8px 10px",
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          fontFamily: "var(--font-mono)",
          color: "var(--text-muted)",
        }}
      >
        {children}
      </pre>
    </div>
  );
}

// Cap the user "sent" bubble's height so an abnormally long message does not
// push the conversation off screen; overflow scrolls inside the bubble.
const USER_BUBBLE_MAX_HEIGHT = 300;
// Generated images remain useful as a glanceable result without taking over
// the conversation. ImagePreview opens the original at full size on click.
const IMAGE_THUMBNAIL_MAX_WIDTH = 420;
const IMAGE_THUMBNAIL_MAX_HEIGHT = 320;

function loadThinkingContent(sessionId: string, entryId: string, blockIndex: number): Promise<string> {
  const key = `${sessionId}:${entryId}:${blockIndex}`;
  const cached = thinkingContentCache.get(key);
  if (cached) {
    thinkingContentCache.delete(key);
    thinkingContentCache.set(key, cached);
    return cached;
  }

  const request = fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(entryId)}/thinking?blockIndex=${blockIndex}`,
  ).then(async (response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json() as { thinking?: unknown };
    if (typeof data.thinking !== "string") throw new Error("Invalid thinking response");
    return data.thinking;
  }).catch((error) => {
    thinkingContentCache.delete(key);
    throw error;
  });

  thinkingContentCache.set(key, request);
  if (thinkingContentCache.size > MAX_THINKING_CACHE_ENTRIES) {
    const oldestKey = thinkingContentCache.keys().next().value;
    if (oldestKey) thinkingContentCache.delete(oldestKey);
  }
  return request;
}

interface Props {
  message: AgentMessage;
  animateIn?: boolean;
  isStreaming?: boolean;
  toolResults?: Map<string, ToolResultMessage>;
  modelNames?: Record<string, string>;
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
  onOpenSession?: (sessionId: string) => void;
  entryId?: string;
  searchBlock?: AssistantContentBlock;
  /** Filter display without renumbering persisted thinking block indices. */
  blockIndices?: number[];
  /** Segment views leave errors and the turn summary to the parent footer. */
  hideMetadata?: boolean;
  onFork?: (entryId: string) => void;
  forkingEntryId?: string | null;
  onNavigate?: (entryId: string) => Promise<boolean>;
  onEditContent?: (message: UserMessage) => void;
  showTimestamp?: boolean;
  prevTimestamp?: number;
  sessionId?: string;
  /** Authoritative charge returned by the relay usage ledger for this response. */
  actualCost?: number;
  /** Aggregated usage for the whole user turn, shown on its final answer. */
  usageOverride?: AgentUsage;
  relayBilling?: TurnRelayBilling;
  /** Hide the model label when the parent renders one shared turn header. */
  showModel?: boolean;
  /** Render an intermediate assistant step's usage as quiet inline text. */
  compactUsage?: boolean;
  /** Image-generation charges belonging to this user request's final answer. */
  imageBilling?: ImageBillingSummary;
  /**
   * Files this turn wrote, derived by the caller from the whole turn's
   * successful write/edit tool calls. ChatWindow computes this because the
   * saved-message path splits tool calls into their own entries, leaving the
   * final answer text-only.
   */
  writtenFiles?: WrittenFile[];
}

export interface ImageBillingSummary {
  imageCount: number;
  chargeCount: number;
  matchedChargeCount: number;
  actualCost: number;
}

export function getModelDisplayName(
  provider: string,
  responseModel: string,
  modelNames?: Record<string, string>,
): string {
  const normalizedProvider = provider.toLowerCase();
  const normalizedResponse = responseModel.toLowerCase();
  const configured = Object.entries(modelNames ?? {}).flatMap(([key, name]) => {
    const separator = key.indexOf(":");
    return separator > 0 && key.slice(0, separator).toLowerCase() === normalizedProvider
      ? [{ id: key.slice(separator + 1).toLowerCase(), name }]
      : [];
  });
  return configured.find((model) => model.id === normalizedResponse)?.name
    ?? configured.find((model) => normalizedResponse.endsWith(`/${model.id}`))?.name
    ?? Object.entries(modelNames ?? {}).find(([key]) => key.toLowerCase() === normalizedResponse)?.[1]
    ?? `${provider}/${responseModel}`;
}

function formatTime(ts?: number): string | null {
  if (!ts) return null;
  const d = new Date(ts);
  const now = new Date();
  const isToday = d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (isToday) return time;
  const date = d.toLocaleDateString([], { month: "short", day: "numeric", year: d.getFullYear() !== now.getFullYear() ? "numeric" : undefined });
  return `${date} ${time}`;
}

export function replaceUserMessageText(message: UserMessage, text: string): UserMessage {
  if (typeof message.content === "string") return { ...message, content: text };

  const content: Array<TextContent | ImageContent> = [];
  let replaced = false;
  for (const block of message.content) {
    if (block.type !== "text") {
      content.push(block);
      continue;
    }
    if (!replaced) {
      content.push({ ...block, text });
      replaced = true;
    }
  }
  if (!replaced) content.unshift({ type: "text", text });
  return { ...message, content };
}

function haveSameRelevantToolResults(
  message: AgentMessage,
  previous: Map<string, ToolResultMessage> | undefined,
  next: Map<string, ToolResultMessage> | undefined,
): boolean {
  if (previous === next || message.role !== "assistant") return true;
  for (const block of (message as AssistantMessage).content ?? []) {
    if (block.type === "toolCall" && previous?.get(block.toolCallId) !== next?.get(block.toolCallId)) {
      return false;
    }
  }
  return true;
}

export const MessageView = memo(function MessageView({ message, animateIn = true, isStreaming, toolResults, modelNames, cwd, onOpenFile, onOpenSession, entryId, searchBlock, blockIndices, hideMetadata, onFork, forkingEntryId, onNavigate, onEditContent, showTimestamp, prevTimestamp, sessionId, actualCost, usageOverride, relayBilling, showModel = true, compactUsage = false, imageBilling, writtenFiles }: Props) {
  if (message.role === "user") {
    return <UserMessageView message={message as UserMessage} animateIn={animateIn} cwd={cwd} sessionId={sessionId} onOpenFile={onOpenFile} entryId={entryId} onNavigate={onNavigate} onEditContent={onEditContent} />;
  }
  if (message.role === "assistant") {
    return <AssistantMessageView message={message as AssistantMessage} animateIn={animateIn} isStreaming={isStreaming} toolResults={toolResults} modelNames={modelNames} cwd={cwd} onOpenFile={onOpenFile} onOpenSession={onOpenSession} showTimestamp={showTimestamp} prevTimestamp={prevTimestamp} sessionId={sessionId} entryId={entryId} searchBlock={searchBlock} blockIndices={blockIndices} hideMetadata={hideMetadata} onFork={onFork} forkingEntryId={forkingEntryId} actualCost={actualCost} usageOverride={usageOverride} relayBilling={relayBilling} showModel={showModel} compactUsage={compactUsage} imageBilling={imageBilling} writtenFiles={writtenFiles} />;
  }
  if (message.role === "toolResult") {
    // Rendered inline under its toolCall — skip standalone rendering if paired
    return null;
  }
  if (message.role === "custom") {
    if ((message as CustomMessage).customType === "compaction") {
      return <CompactionMessageView message={message as CustomMessage} />;
    }
    if (message.customType === SUBAGENT_NOTIFICATION_TYPE) {
      if (isSubagentToolDetails(message.details)) {
        return <SubagentRunRow run={message.details} onOpenSession={onOpenSession} />;
      }
      return null;
    }
    return <CustomMessageView message={message as CustomMessage} cwd={cwd} sessionId={sessionId} onOpenFile={onOpenFile} />;
  }
  if (message.role === "bashExecution") {
    return <BashExecutionView message={message as BashExecutionMessage} sessionId={sessionId} />;
  }
  return null;
}, (prev, next) => {
  return prev.message === next.message
    && prev.animateIn === next.animateIn
    && prev.isStreaming === next.isStreaming
    && haveSameRelevantToolResults(prev.message, prev.toolResults, next.toolResults)
    && prev.modelNames === next.modelNames
    && prev.cwd === next.cwd
    && prev.onOpenFile === next.onOpenFile
    && prev.onOpenSession === next.onOpenSession
    && prev.entryId === next.entryId
    && prev.searchBlock === next.searchBlock
    && prev.blockIndices?.join(",") === next.blockIndices?.join(",")
    && prev.hideMetadata === next.hideMetadata
    && prev.onFork === next.onFork
    && prev.forkingEntryId === next.forkingEntryId
    && prev.onNavigate === next.onNavigate
    && prev.onEditContent === next.onEditContent
    && prev.showTimestamp === next.showTimestamp
    && prev.prevTimestamp === next.prevTimestamp
    && prev.actualCost === next.actualCost
    && prev.usageOverride === next.usageOverride
    && prev.relayBilling === next.relayBilling
    && prev.showModel === next.showModel
    && prev.compactUsage === next.compactUsage
    && prev.imageBilling === next.imageBilling
    && prev.writtenFiles === next.writtenFiles
    && prev.sessionId === next.sessionId;
});

function UserMessageView({ message, animateIn, cwd, sessionId, onOpenFile, entryId, onNavigate, onEditContent }: {
  message: UserMessage;
  animateIn: boolean;
  cwd?: string;
  sessionId?: string;
  onOpenFile?: (filePath: string) => void;
  entryId?: string;
  onNavigate?: (entryId: string) => Promise<boolean>;
  onEditContent?: (message: UserMessage) => void;
}) {
  const { t } = useI18n();
  const [hovered, setHovered] = useState(false);
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const openFileMenu = useFileContextMenu();

  const { text: content, filePaths, imagePaths } = getUserMessageDisplay(message);

  const imageBlocks: ImageContent[] =
    typeof message.content === "string"
      ? []
      : message.content.filter((b): b is ImageContent => b.type === "image");

  const commandText = skillExpansionToCommand(content);
  const commandSeparator = commandText?.search(/\s/) ?? -1;
  const commandName = commandText
    ? commandSeparator === -1 ? commandText : commandText.slice(0, commandSeparator)
    : "";
  const commandArgs = commandText && commandSeparator !== -1
    ? commandText.slice(commandSeparator + 1)
    : "";

  const time = formatTime(message.timestamp);
  const copyTarget = commandText ?? content;
  const editTarget = commandText ? replaceUserMessageText(message, appendFileAttachmentPaths(
    appendImageAttachmentPaths(commandText, imagePaths.map((filePath) => ({ filePath }))), filePaths,
  )) : message;

  const imageBlocksNode = imageBlocks.length > 0 && (
    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: content ? 8 : 0 }}>
      {imageBlocks.map((img, i) => {
        // lib/types.ts ImageContent uses {source:{type,data,media_type,url}}
        // pi-ai on-disk format uses flat {data, mimeType} — handle both
        const flat = img as unknown as { data?: string; mimeType?: string };
        const src = img.source
          ? img.source.type === "base64"
            ? `data:${img.source.media_type};base64,${img.source.data}`
            : img.source.url ?? ""
          : flat.data
            ? `data:${flat.mimeType};base64,${flat.data}`
            : "";
        return (
          <ImagePreview key={i} src={src}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={src}
              alt=""
              loading="lazy"
              decoding="async"
              style={{ maxWidth: 240, maxHeight: 240, borderRadius: 6, objectFit: "contain", display: "block", border: "1px solid rgba(59,130,246,0.15)" }}
            />
          </ImagePreview>
        );
      })}
    </div>
  );
  const canNavigate = !!entryId && !!onNavigate;

  const copyContent = () => {
    copyText(copyTarget).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div
      className={animateIn ? "ui-msg-enter" : undefined}
      style={{ marginBottom: 16, display: "flex", flexDirection: "column", alignItems: "flex-end" }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <div style={{ display: "flex", alignItems: "flex-end", gap: 6, maxWidth: "85%" }}>
        <div
          style={{
            flex: 1,
            minWidth: 0,
            background: "var(--user-bg)",
            border: "1px solid color-mix(in srgb, var(--accent) 16%, transparent)",
            borderRadius: "18px 18px 6px 18px",
            padding: "9px 14px",
            fontSize: "calc(14px + var(--chat-font-size-offset, 0px))",
            lineHeight: 1.6,
            color: "var(--text)",
            wordBreak: "break-word",
            maxHeight: USER_BUBBLE_MAX_HEIGHT,
            overflowY: "auto",
          }}
        >
          {filePaths && (
            <ul className={`flex list-none flex-wrap gap-1.5 p-0 ${content || imageBlocks.length > 0 ? "mb-2" : ""}`}>
              {filePaths.map((filePath) => {
                const filename = getFileName(filePath);
                const label = <>
                  <span aria-hidden="true" className="shrink-0">{getFileIcon(filename, 14)}</span>
                  <span className="truncate">{filename}</span>
                </>;
                const classes = "inline-flex max-w-full items-center gap-1.5 rounded-md border border-border px-2 py-0.5 text-xs";
                const preview = onOpenFile ? () => onOpenFile(filePath) : undefined;
                return (
                  <li key={filePath} className="max-w-full min-w-0" onContextMenu={(event) => openFileMenu(event, { filePath, sessionId, onPreview: preview })}>
                    {preview ? (
                      <button className={`${classes} hover:bg-bg-hover`} type="button" title={filename} onClick={preview}>{label}</button>
                    ) : <span className={classes} title={filename}>{label}</span>}
                  </li>
                );
              })}
            </ul>
          )}
          {commandText ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
              {imageBlocksNode}
              <div style={{ display: "flex", alignItems: "flex-start", gap: 8, flexWrap: "wrap" }}>
                <button
                  onClick={() => setExpanded((prev) => !prev)}
                  title={expanded ? t("i18n.collapse") : t("i18n.expand")}
                  aria-expanded={expanded}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    flexShrink: 0,
                    padding: 0,
                    background: "none",
                    border: "none",
                    cursor: "pointer",
                    color: "var(--accent)",
                    fontFamily: "var(--font-mono)",
                    fontSize: "calc(13px + var(--chat-font-size-offset, 0px))",
                    textAlign: "left",
                  }}
                >
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {commandName}
                  </span>
                  <svg
                    width="11"
                    height="11"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    style={{ flexShrink: 0, opacity: 0.75, transform: expanded ? "rotate(180deg)" : "none", transition: "transform 0.15s" }}
                    aria-hidden="true"
                  >
                    <polyline points="6 9 12 15 18 9" />
                  </svg>
                </button>
                {commandArgs && (
                  <span style={{
                    color: "var(--text)",
                    fontSize: "calc(14px + var(--chat-font-size-offset, 0px))",
                    lineHeight: 1.6,
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                    minWidth: 0,
                    flex: 1,
                  }}>
                    {commandArgs}
                  </span>
                )}
              </div>
              {expanded && (
                <MarkdownBody className="markdown-user-message" cwd={cwd} sessionId={sessionId} onOpenFile={onOpenFile}>{content}</MarkdownBody>
              )}
            </div>
          ) : (
          <>
          {imageBlocksNode}
          {content && <SafeMarkdownBody className="markdown-user-message" cwd={cwd} sessionId={sessionId} onOpenFile={onOpenFile}>{content}</SafeMarkdownBody>}
          </>
          )}
        </div>

      </div>

      {/* Bottom row: action buttons + timestamp */}
      <div style={{
        display: "flex", alignItems: "center", justifyContent: "flex-end",
        gap: 6, marginTop: 3,
      }}>
        {message.isSteering && <span className="text-[11px] text-text-dim">{t("chat.steeringMessage")}</span>}
        <div style={{
          display: "flex", gap: 3,
          opacity: hovered ? 1 : 0,
          pointerEvents: hovered ? "auto" : "none",
          transition: "opacity 0.12s",
        }}>
          <button
            onClick={copyContent}
             title={t("i18n.copyMessage")}
            style={{
              display: "flex", alignItems: "center", gap: 4,
              padding: "3px 8px", height: 22,
              background: "none", border: "none",
              borderRadius: 5,
              color: copied ? "var(--accent)" : "var(--text-dim)",
              cursor: "pointer",
              fontSize: 11, fontWeight: 400,
              whiteSpace: "nowrap",
              transition: "color 0.12s",
            }}
            onMouseEnter={(e) => { if (!copied) e.currentTarget.style.color = "var(--accent)"; }}
            onMouseLeave={(e) => { if (!copied) e.currentTarget.style.color = "var(--text-dim)"; }}
          >
            {copied ? (
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            ) : (
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>
            )}
             {copied ? t("i18n.copied") : t("i18n.copy")}
          </button>
          {canNavigate && (
            <button
              onClick={() => void onNavigate!(entryId!).then((navigated) => {
                if (navigated) onEditContent?.(editTarget);
              })}
               title={t("i18n.editFromHereTitle")}
              style={{
                display: "flex", alignItems: "center", gap: 4,
                padding: "3px 8px", height: 22,
                background: "none", border: "none",
                borderRadius: 5,
                color: "var(--text-dim)",
                cursor: "pointer",
                fontSize: 11, fontWeight: 400,
                whiteSpace: "nowrap",
                transition: "color 0.12s",
              }}
              onMouseEnter={(e) => { e.currentTarget.style.color = "var(--accent)"; }}
              onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-dim)"; }}
            >
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="15 10 20 15 15 20" />
                <path d="M4 4v7a4 4 0 0 0 4 4h12" />
              </svg>
               {t("i18n.editFromHere")}
            </button>
          )}
        </div>
        {time && <span style={{ fontSize: 10, color: "var(--text-dim)" }}>{time}</span>}
      </div>
    </div>
  );
}

function AssistantMessageView({
  message,
  animateIn,
  isStreaming,
  toolResults,
  modelNames,
  cwd,
  onOpenFile,
  onOpenSession,
  showTimestamp,
  prevTimestamp,
  sessionId,
  entryId,
  searchBlock,
  blockIndices,
  hideMetadata = false,
  onFork,
  forkingEntryId,
  actualCost,
  usageOverride,
  relayBilling,
  showModel = true,
  compactUsage = false,
  imageBilling,
  writtenFiles,
}: {
  message: AssistantMessage;
  animateIn: boolean;
  isStreaming?: boolean;
  toolResults?: Map<string, ToolResultMessage>;
  modelNames?: Record<string, string>;
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
  onOpenSession?: (sessionId: string) => void;
  showTimestamp?: boolean;
  prevTimestamp?: number;
  sessionId?: string;
  entryId?: string;
  searchBlock?: AssistantContentBlock;
  blockIndices?: number[];
  hideMetadata?: boolean;
  onFork?: (entryId: string) => void;
  forkingEntryId?: string | null;
  actualCost?: number;
  usageOverride?: AgentUsage;
  relayBilling?: TurnRelayBilling;
  showModel?: boolean;
  compactUsage?: boolean;
  imageBilling?: ImageBillingSummary;
  writtenFiles?: WrittenFile[];
}) {
  const { t } = useI18n();
  const canFork = !!onFork && !!entryId && !isStreaming && !hideMetadata;
  const forking = !!forkingEntryId && forkingEntryId === entryId;
  const time = showTimestamp ? formatTime(message.timestamp) : null;
  const blockItems = useMemo(() => (message.content ?? [])
    .map((block, originalIndex) => ({ block, originalIndex }))
    .filter(({ block, originalIndex }) => (!blockIndices || blockIndices.includes(originalIndex))
      && !isEmptyThinkingBlock(block, { isStreaming })), [message.content, isStreaming, blockIndices]);
  const blocks = useMemo(() => blockItems.map(({ block }) => block), [blockItems]);
  const providerError = hideMetadata ? null : getAssistantErrorMessage(message, { isStreaming });
  const connectionTimedOut = isRelayConnectTimeoutError(providerError);
  const providerErrorDisplay = connectionTimedOut
    ? t("chat.relayConnectionTimeout")
    : isTruncatedResponseError(providerError)
      ? t("chat.responseInterrupted")
      : providerError;
  const [hovered, setHovered] = useState(false);
  const [copied, setCopied] = useState(false);
  const streamStartRef = useRef<number | null>(null);
  const [tps, setTps] = useState<number | null>(null);
  const blockItemsRef = useRef(blockItems);
  blockItemsRef.current = blockItems;
  const tokenEstimateCacheRef = useRef<Map<number, TokenEstimateCacheEntry>>(new Map());
  const estimatedTokens = useMemo(() => {
    if (!isStreaming) {
      tokenEstimateCacheRef.current = new Map();
      return 0;
    }
    const nextCache = new Map<number, TokenEstimateCacheEntry>();
    let total = 0;
    for (const { block, originalIndex } of blockItems) {
      const text = getTokenEstimateText(block);
      if (text === null) continue;
      const tokens = estimateUpdatedTokens(tokenEstimateCacheRef.current.get(originalIndex), text);
      nextCache.set(originalIndex, { text, tokens });
      total += tokens;
    }
    tokenEstimateCacheRef.current = nextCache;
    return total;
  }, [blockItems, isStreaming]);
  const estimatedTokensRef = useRef(estimatedTokens);
  estimatedTokensRef.current = estimatedTokens;

  // Streaming-based timing for thinking blocks
  const blockStartTimesRef = useRef<Map<number, number>>(new Map());
  const [streamingDurations, setStreamingDurations] = useState<Map<number, number>>(new Map());

  // Thinking duration derived from file timestamps: time from prev message end to this message end
  // This is the total generation time (thinking + any text before first tool call)
  const thinkingDurationFromFile = useMemo<number | undefined>(() => {
    if (!message.timestamp || !prevTimestamp) return undefined;
    const secs = Math.round((message.timestamp - prevTimestamp) / 1000);
    return secs > 0 ? secs : undefined;
  }, [message.timestamp, prevTimestamp]);

  const textContent = (blockIndices?.length === 0 && !hideMetadata ? message.content : blocks)
    .filter((b): b is TextContent => b.type === "text")
    .map((b) => b.text)
    .join("\n");

  const copyContent = () => {
    copyText(textContent).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  useEffect(() => {
    if (!isStreaming) {
      // Finalise any un-finished thinking block durations on stream end
      const now = new Date().getTime();
      setStreamingDurations((prev: Map<number, number>) => {
        const next = new Map(prev);
        for (const [idx, start] of blockStartTimesRef.current) {
          if (!next.has(idx)) next.set(idx, Math.round((now - start) / 1000));
        }
        return next;
      });
      streamStartRef.current = null;
      setTps(null);
      return;
    }
    const tick = () => {
      const items = blockItemsRef.current;
      const now = Date.now();

      // Record start time for each block the first time we see it
      items.forEach(({ originalIndex }) => {
        if (!blockStartTimesRef.current.has(originalIndex)) blockStartTimesRef.current.set(originalIndex, now);
      });

      // When a non-last block has a successor already started, finalise its duration
      setStreamingDurations((prev: Map<number, number>) => {
        let changed = false;
        const next = new Map(prev);
        for (let i = 0; i < items.length - 1; i++) {
          const originalIndex = items[i].originalIndex;
          const nextOriginalIndex = items[i + 1].originalIndex;
          if (!next.has(originalIndex) && blockStartTimesRef.current.has(originalIndex)) {
            const start = blockStartTimesRef.current.get(originalIndex)!;
            const nextStart = blockStartTimesRef.current.get(nextOriginalIndex) ?? now;
            next.set(originalIndex, Math.round((nextStart - start) / 1000));
            changed = true;
          }
        }
        return changed ? next : prev;
      });

      const tokens = estimatedTokensRef.current;
      if (tokens === 0) return;
      if (streamStartRef.current === null) streamStartRef.current = now;
      const elapsed = (now - streamStartRef.current) / 1000;
      if (elapsed > 0.5) setTps(tokens / elapsed);
    };
    const id = setInterval(tick, 300);
    return () => clearInterval(id);
  }, [isStreaming]);

  if (blocks.length === 0 && !isStreaming && !providerError && !usageOverride && !imageBilling && !writtenFiles?.length && !textContent && !canFork) return null;

  return (
    <div
      data-message-role="assistant"
      data-entry-id={entryId}
      className={animateIn ? "ui-msg-enter" : undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {/* Model label */}
      {!hideMetadata && (showModel && message.provider || isStreaming) && <div
        style={{
          fontSize: 11,
          color: "var(--text-dim)",
          marginBottom: 6,
          display: "flex",
          alignItems: "center",
          gap: 6,
        }}
      >
        {showModel && message.provider && (
          <span className="ui-stat-chip" title={getModelDisplayName(message.provider, message.model, modelNames)}>
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 3l1.9 5.4L19 10l-5.1 1.6L12 17l-1.9-5.4L5 10l5.1-1.6L12 3z" />
            </svg>
            {getModelDisplayName(message.provider, message.model, modelNames)}
          </span>
        )}
        {isStreaming && (() => {
          const est = Math.round(estimatedTokens);
          return (
            <>

              {est > 0 && (
                <span style={{ display: "flex", alignItems: "center", gap: 4, color: "var(--text)" }} title={t("i18n.estimatedTokens")}>
                  <span style={{ display: "flex", alignItems: "center", gap: 2, fontSize: 11, fontWeight: 400 }}>
                    <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
                      <line x1="5" y1="1.5" x2="5" y2="8.5" /><polyline points="2 6 5 8.5 8 6" />
                    </svg>
                    {est}
                  </span>
                  {tps !== null && (() => {
                    const bg = tps >= 50 ? "#53b3cb" : tps >= 30 ? "#9bc53d" : tps >= 15 ? "#f9c22e" : "#e01a4f";
                    return (
                      <span style={{ marginLeft: 6, padding: "1px 6px", borderRadius: 4, background: bg, color: "#fff", fontSize: 11, fontWeight: 400 }}>
                        {tps.toFixed(1)} t/s
                      </span>
                    );
                  })()}
                </span>
              )}
            </>
          );
        })()}
      </div>}

      <div className="chat-assistant-blocks">
        {blockItems.map(({ block, originalIndex }) => (
          <BlockView key={`${entryId ?? "stream"}-${originalIndex}`} block={block} searchTarget={block === searchBlock} toolResults={toolResults} isStreaming={isStreaming} streamingDuration={streamingDurations.get(originalIndex) ?? (block.type === "thinking" ? thinkingDurationFromFile : undefined)} cwd={cwd} onOpenFile={onOpenFile} onOpenSession={onOpenSession} sessionId={sessionId} entryId={entryId} blockIndex={originalIndex} />
        ))}
      </div>

      {providerErrorDisplay && (
        <div
          role="alert"
          style={{
            marginTop: blocks.length > 0 ? 8 : 0,
            padding: "7px 10px",
            border: "1px solid rgba(239,68,68,0.3)",
            borderRadius: 6,
            background: "rgba(239,68,68,0.07)",
            color: "#ef4444",
            fontFamily: connectionTimedOut ? undefined : "var(--font-mono)",
            fontSize: 12,
            lineHeight: 1.5,
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
          }}
        >
          {connectionTimedOut ? providerErrorDisplay : `${t("chat.modelError")}: ${providerErrorDisplay}`}
          {connectionTimedOut && (
            <details className="mt-1">
              <summary className="cursor-pointer">{t("chat.errorTechnicalDetails")}</summary>
              <div className="mt-1 font-mono">{providerError}</div>
            </details>
          )}
        </div>
      )}

      {writtenFiles && writtenFiles.length > 0 && (
        <TurnWrittenFiles files={writtenFiles} cwd={cwd} onOpenFile={onOpenFile} />
      )}

      {!hideMetadata && <div style={{
        display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, marginTop: 4,
      }}>
      {!isStreaming && (() => {
          const usage = usageOverride ?? message.usage;
          if (!usage && (!imageBilling || imageBilling.chargeCount === 0)) return null;
          if (compactUsage) {
            if (!usage) return null;
            const compactParts = [
              usage.input > 0 ? `${t("session.input")} ${usage.input.toLocaleString()}` : null,
              usage.output > 0 ? `${t("session.output")} ${usage.output.toLocaleString()}` : null,
              usage.cacheRead > 0 ? `${t("session.cacheRead")} ${usage.cacheRead.toLocaleString()}` : null,
              usage.cacheWrite > 0 ? `${t("session.cacheWrite")} ${usage.cacheWrite.toLocaleString()}` : null,
              (actualCost !== undefined || usage.cost?.total > 0)
                ? `${t("relay.usage.estimatedChargeShort")} ${formatUsdPrecise(actualCost ?? usage.cost.total)}`
                : null,
            ].filter((part): part is string => Boolean(part));
            if (compactParts.length === 0) return null;
            return (
              <div className="ui-usage-compact" title={t("relay.usage.intermediateStats")}>
                {compactParts.join(" · ")}
              </div>
            );
          }
          let syncedCost = actualCost;
          if (relayBilling) {
            syncedCost = relayBilling.matchedCount === relayBilling.requestCount
              ? relayBilling.matchedCost
              : undefined;
          }
          let costTip = syncedCost !== undefined
            ? t("relay.usage.actualCharge")
            : isRelayProviderId(message.provider) ? t("relay.usage.estimatedCharge") : t("session.cost");
          let cost = syncedCost !== undefined
            ? formatUsdPrecise(syncedCost)
            : usage?.cost?.total ? formatUsdPrecise(usage.cost.total) : null;
          if (relayBilling && syncedCost === undefined) {
            if (relayBilling.matchedCount > 0) {
              cost = t("relay.usage.partialCharge", { cost: formatUsdPrecise(relayBilling.matchedCost) });
              costTip = t("relay.usage.partialChargeTip", {
                matched: relayBilling.matchedCount,
                total: relayBilling.requestCount,
              });
            } else if (relayBilling.estimatedCost !== undefined) {
              cost = t("relay.usage.estimatedValue", { cost: formatUsdPrecise(relayBilling.estimatedCost) });
              costTip = t("relay.usage.estimatedCharge");
            } else {
              cost = t("relay.usage.chargePending");
              costTip = t("relay.usage.chargePendingTip");
            }
          }
          const summaryTip = (label: string) => usageOverride
            ? t("relay.usage.turnSummary", { label })
            : label;
          const arrow = "M12 19V5m-7 7 7-7 7 7";
          return (
            <div className="ui-stat-row">
              {usage && usage.input > 0 && (
                <span className="ui-stat-chip" data-tip={summaryTip(t("session.input"))}>
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={arrow} /></svg>
                  {usage.input.toLocaleString()}
                </span>
              )}
              {usage && usage.output > 0 && (
                <span className="ui-stat-chip" data-tip={summaryTip(t("session.output"))}>
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 5v14" /><path d="m19 12-7 7-7-7" /></svg>
                  {usage.output.toLocaleString()}
                </span>
              )}
              {usage && usage.cacheRead > 0 && (
                <span className="ui-stat-chip" data-tip={summaryTip(t("session.cacheRead"))}>
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" /></svg>
                  {usage.cacheRead.toLocaleString()}
                </span>
              )}
              {usage && usage.cacheWrite > 0 && (
                <span className="ui-stat-chip" data-tip={summaryTip(t("session.cacheWrite"))}>
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m12 3 9 5-9 5-9-5 9-5Z" /><path d="m3 14 9 5 9-5" /></svg>
                  {usage.cacheWrite.toLocaleString()}
                </span>
              )}
              {cost && (
                <span className={`ui-stat-chip ui-stat-chip-cost${syncedCost !== undefined ? " is-synced" : relayBilling ? " is-pending" : ""}`} data-tip={summaryTip(costTip)}>
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M14.8 9.7c-.4-1-1.5-1.7-2.8-1.7-1.6 0-2.9.9-2.9 2.1 0 1.2 1.1 1.8 2.9 2.1 1.8.3 2.9 1 2.9 2.2 0 1.2-1.3 2.1-2.9 2.1-1.4 0-2.5-.7-2.9-1.7" /><path d="M12 6.8v10.4" /></svg>
                  {cost}
                </span>
              )}
              {imageBilling && imageBilling.chargeCount > 0 && (
                <span
                  className={`ui-stat-chip ui-stat-chip-image ${imageBilling.matchedChargeCount === imageBilling.chargeCount ? "is-synced" : "is-pending"}`}
                  data-tip={imageBilling.matchedChargeCount === imageBilling.chargeCount
                    ? t("relay.usage.imageChargeSynced", { count: imageBilling.chargeCount })
                    : t("relay.usage.imageChargePending", { count: imageBilling.chargeCount - imageBilling.matchedChargeCount })}
                >
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="3" y="4" width="18" height="16" rx="2" />
                    <circle cx="8.5" cy="9" r="1.4" />
                    <path d="m21 15-4.5-4.5L9 18l-2.5-2.5L3 19" />
                  </svg>
                  {imageBilling.matchedChargeCount === imageBilling.chargeCount
                    ? t("relay.usage.imageCharge", { cost: formatUsdPrecise(imageBilling.actualCost) })
                    : t("relay.usage.syncing")}
                </span>
              )}
            </div>
          );
        })()}
        {textContent && !isStreaming && (
          <button
            onClick={copyContent}
             title={t("i18n.copyMessage")}
            style={{
              display: "flex", alignItems: "center", gap: 4,
              padding: "3px 8px", height: 22,
              background: "none", border: "none",
              borderRadius: 5,
              color: copied ? "var(--accent)" : "var(--text-dim)",
              cursor: "pointer",
              fontSize: 11, fontWeight: 400,
              whiteSpace: "nowrap",
              opacity: hovered ? 1 : 0,
              pointerEvents: hovered ? "auto" : "none",
              transition: "opacity 0.12s, color 0.12s",
            }}
            onMouseEnter={(e) => { if (!copied) e.currentTarget.style.color = "var(--accent)"; }}
            onMouseLeave={(e) => { if (!copied) e.currentTarget.style.color = "var(--text-dim)"; }}
          >
            {copied ? (
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            ) : (
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>
            )}
             {copied ? t("i18n.copied") : t("i18n.copy")}
          </button>
        )}
        {canFork && (
          <button
            type="button"
            onClick={() => onFork(entryId)}
            disabled={Boolean(forkingEntryId)}
            aria-busy={forking || undefined}
            title={t(forking ? "i18n.creatingSession" : "chat.branchFromReplyHint")}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs text-text-muted transition-colors hover:bg-bg-hover hover:text-text disabled:cursor-wait disabled:opacity-60"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M6 6v12m0-3h6a6 6 0 0 0 6-6" />
              <circle cx="6" cy="4" r="2" /><circle cx="6" cy="20" r="2" /><circle cx="18" cy="7" r="2" />
            </svg>
            {t(forking ? "i18n.creating" : "chat.branchFromReply")}
          </button>
        )}
        {time && !isStreaming && (
          <span style={{ fontSize: 10, color: "var(--text-dim)", marginLeft: "auto" }}>{time}</span>
        )}
      </div>}
    </div>
  );
}

function BlockView({ block, searchTarget, toolResults, isStreaming, streamingDuration, cwd, onOpenFile, onOpenSession, sessionId, entryId, blockIndex }: { block: AssistantContentBlock; searchTarget?: boolean; toolResults?: Map<string, ToolResultMessage>; isStreaming?: boolean; streamingDuration?: number; cwd?: string; onOpenFile?: (filePath: string) => void; onOpenSession?: (sessionId: string) => void; sessionId?: string; entryId?: string; blockIndex: number }) {
  if (block.type === "text") {
    if (isMalformedAssistantToolText(block.text)) {
      return <pre data-message-text data-search-target={searchTarget || undefined} className="whitespace-pre-wrap break-words text-xs text-text-muted">{block.text}</pre>;
    }
    return <div data-message-text data-search-target={searchTarget || undefined}><TextBlock block={block as TextContent} isStreaming={isStreaming} cwd={cwd} sessionId={sessionId} onOpenFile={onOpenFile} /></div>;
  }
  if (block.type === "image") {
    return <AssistantImageBlock block={block as ImageContent} />;
  }
  if (block.type === "thinking") {
    return <ThinkingBlock block={block as ThinkingContent} duration={streamingDuration} isStreaming={isStreaming} sessionId={sessionId} entryId={entryId} blockIndex={blockIndex} />;
  }
  if (block.type === "toolCall") {
    const tc = block as ToolCallContent;
    const result = toolResults?.get(tc.toolCallId);
    return <ToolCallBlock block={tc} result={result} onOpenSession={onOpenSession} cwd={cwd} sessionId={sessionId} />;
  }
  return null;
}

function TextBlock({ block, isStreaming, cwd, sessionId, onOpenFile }: { block: TextContent; isStreaming?: boolean; cwd?: string; sessionId?: string; onOpenFile?: (filePath: string) => void }) {
  return <SafeMarkdownBody isStreaming={isStreaming} cwd={cwd} sessionId={sessionId} onOpenFile={onOpenFile}>{block.text}</SafeMarkdownBody>;
}

function AssistantImageBlock({ block }: { block: ImageContent }) {
  const src = imageSource(block);
  if (!src) return null;

  return (
    <div data-message-image style={{ display: "flex", maxWidth: "100%" }}>
      <ImagePreview src={src} style={{ maxWidth: "100%" }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={src}
          alt=""
          loading="lazy"
          style={{
            display: "block",
            maxWidth: `min(100%, ${IMAGE_THUMBNAIL_MAX_WIDTH}px)`,
            maxHeight: IMAGE_THUMBNAIL_MAX_HEIGHT,
            borderRadius: 8,
            objectFit: "contain",
            border: "1px solid var(--border)",
            background: "var(--bg-subtle)",
          }}
        />
      </ImagePreview>
    </div>
  );
}

export function ThinkingBlock({ block, duration, isStreaming = false, sessionId, entryId, blockIndex }: {
  block: ThinkingContent;
  duration?: number;
  isStreaming?: boolean;
  sessionId?: string;
  entryId?: string;
  blockIndex: number;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const { ref: thinkingToggleRef, holdPlace: holdThinkingPlace } = useFoldInPlace<HTMLButtonElement>(expanded);
  const [content, setContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tRef = useRef(t);
  tRef.current = t;

  // Load deferred history content whenever the block is expanded.
  // loadThinkingContent() memoizes in-flight promises and drops failed ones
  // from its cache, so re-running this effect is cheap and a failed load can
  // be retried by collapsing and expanding the block again.
  useEffect(() => {
    if (!expanded || !block.deferred || content !== null) return;
    if (!sessionId || !entryId) {
      setError(tRef.current("i18n.thinkingUnavailable"));
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    loadThinkingContent(sessionId, entryId, blockIndex)
      .then((value) => {
        if (!cancelled) {
          setContent(value);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [expanded, block.deferred, content, sessionId, entryId, blockIndex]);

  return (
    <div style={{
      minWidth: 0,
      fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
      lineHeight: 1.5,
    }}>
      <button
        ref={thinkingToggleRef}
        type="button"
        aria-expanded={expanded}
        title={t("chat.thinkingVisibilityHint")}
        className={expanded ? "ui-sticky-collapse-header" : undefined}
        onClick={() => {
          if (expanded) holdThinkingPlace();
          setExpanded((v) => !v);
        }}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          width: "100%",
          minWidth: 0,
          minHeight: 26,
          padding: "2px 8px",
          background: expanded ? "var(--bg)" : "transparent",
          border: "none",
          color: "var(--text-muted)",
          cursor: "pointer",
          font: "inherit",
          textAlign: "left",
        }}
      >
        <ThinkingIcon active={expanded || isStreaming} />
        <span style={{ flexShrink: 0, fontWeight: 500 }}>{t("chat.thinkingBlockTitle")}</span>
        {!expanded && isStreaming && !block.thinking && (
          <span style={{ minWidth: 0, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-muted)" }}>
            {t("chat.thinkingPending")}
          </span>
        )}
        {duration !== undefined && (
          <span style={{ marginLeft: "auto", flexShrink: 0, color: "var(--text-dim)", fontVariantNumeric: "tabular-nums", fontSize: 11 }}>{duration}s</span>
        )}
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0, color: "var(--text-muted)", transform: expanded ? "rotate(90deg)" : "none", transition: "transform 0.15s" }}>
          <polyline points="4 2.5 7.5 6 4 9.5" />
        </svg>
      </button>
      {expanded && (
        <div
          style={{
            minWidth: 0,
            marginTop: 4,
            padding: "8px 10px",
            border: "1px solid var(--border)",
            borderRadius: 6,
            color: error ? "#f87171" : "var(--text-muted)",
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
            fontFamily: "var(--font-mono)",
            fontSize: "calc(11px + var(--chat-font-size-offset, 0px))",
          }}
        >
           {loading ? t("i18n.loadingThinking") : error ?? (block.deferred ? content : block.thinking)}
        </div>
      )}
    </div>
  );
}

const SUBAGENT_RUN_STATUSES = new Set<string>(["queued", "starting", "running", "completed", "failed", "aborted", "interrupted"]);

export function isSubagentToolDetails(value: unknown): value is SubagentToolDetails {
  if (!value || typeof value !== "object") return false;
  const details = value as Partial<SubagentToolDetails>;
  return details.kind === "pi-web-subagent" && typeof details.sessionId === "string" && Boolean(details.sessionId)
    && typeof details.description === "string" && typeof details.profile === "string"
    && typeof details.status === "string" && SUBAGENT_RUN_STATUSES.has(details.status);
}

function SubagentRunRow({ run, onOpenSession }: { run: SubagentToolDetails; onOpenSession?: (sessionId: string) => void }) {
  const { t } = useI18n();
  const name = getSubagentDisplayName(run, t);
  const label = t(`subagent.row.${run.status}`, { name });
  const active = run.status === "starting" || run.status === "running";
  const icon = (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`shrink-0 ${active ? "text-accent" : ""}`}>
      <rect x="5" y="7" width="14" height="11" rx="2" /><path d="M9 11h.01M15 11h.01M9 15h6M12 7V4M10 4h4" />
    </svg>
  );
  const rowClass = `my-1 inline-flex min-h-7 max-w-full items-center gap-2 px-1 text-xs ${run.status === "failed" ? "text-[var(--error,#ef4444)]" : "text-text-muted"}`;
  if (!onOpenSession) return <div className={rowClass}>{icon}<span className="truncate">{label}</span></div>;

  return (
    <button
      type="button"
      className={`ui-menu-item ${rowClass} cursor-pointer rounded-md hover:bg-bg-hover`}
      data-subagent-session={run.sessionId}
      onClick={() => onOpenSession(run.sessionId)}
      title={t("subagent.open")}
    >
      {icon}
      <span className="min-w-0 truncate">{label}</span>
      <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true" className="shrink-0"><path d="m4 2.5 3.5 3.5L4 9.5" /></svg>
    </button>
  );
}

function UserQuestionSummary({ result }: { result?: ToolResultMessage }) {
  const { t } = useI18n();
  const details = result?.details as UserQuestionResult | undefined;
  if (details?.status === "answered" && Array.isArray(details.answers)) {
    return (
      <details className="my-1 min-w-0 rounded-md border border-border px-3 py-2 text-xs text-text-muted">
        <summary className="cursor-pointer">{t("chat.userQuestion.answered")}</summary>
        <dl className="mt-2 space-y-2 [overflow-wrap:anywhere]">
          {details.answers.map(({ question, answer }, index) => (
            <div key={index}>
              <dt className="font-medium text-text">{question}</dt>
              <dd className="whitespace-pre-wrap">{answer}</dd>
            </div>
          ))}
        </dl>
      </details>
    );
  }
  const key = !result ? "waiting" : details?.status === "skipped" ? "skipped" : "unavailable";
  return <div className="my-1 px-1 text-xs text-text-muted">{t(`chat.userQuestion.${key}`)}</div>;
}

function ToolCallBlock({ block, result, onOpenSession, cwd, sessionId }: { block: ToolCallContent; result?: ToolResultMessage; onOpenSession?: (sessionId: string) => void; cwd?: string; sessionId?: string }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [webCardFailed, setWebCardFailed] = useState(false);
  const webCardHost = useWebCardHost();
  const { ref: toolHeaderRef, holdPlace: holdToolPlace } = useFoldInPlace<HTMLDivElement>(expanded);

  if (block.toolName === USER_QUESTION_TOOL) return <UserQuestionSummary result={result} />;
  const isStreamingInput = block.rawInput !== undefined;
  if (!webCardFailed && !isStreamingInput && webCardHost.cards.has(block.toolName)) {
    const requestId = webCardHost.claimedToolCallId === block.toolCallId ? webCardHost.claimedRequestId : null;
    return (
      <PluginToolCard
        block={block}
        result={result}
        sessionId={sessionId ?? webCardHost.sessionId}
        cwd={cwd ?? webCardHost.cwd}
        requestId={requestId}
        onAnswer={webCardHost.onAnswer}
        onFallBack={webCardHost.onFallBack}
        onFailed={() => setWebCardFailed(true)}
      />
    );
  }
  const isCodemode = block.toolName === CODEMODE_TOOL_NAME;
  const cmScript = isCodemode ? codemodeScript(block.input) : null;
  const cmCalls = isCodemode ? codemodeCalls(result?.details) : { calls: [], omitted: 0 };
  const isEditTool = isEditToolName(block.toolName);
  const resultDiff = expanded && result && !result.isError ? getResultDiff(result) : null;

  const resultContent = expanded && result
    ? (isCodemode ? stripCodemodeHeader(result.content) : result.content)
    : [];
  const resultText = expanded && result
    ? resultContent.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("\n")
    : "";
  const deliveredImages = getDeliveredToolImages(result, block.toolName, cwd, sessionId);
  const resultImages = expanded && deliveredImages.length === 0
    ? getToolResultImages(result, block.toolName, cwd, sessionId)
    : deliveredImages;
  const isError = result?.isError ?? false;
  const resultIsEmpty = resultText.trim() === "(no output)" || resultText.trim() === "";
  const subagent = isSubagentToolDetails(result?.details) ? result.details : null;
  const durationMs = result?.durationMs;
  const duration = typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0
    ? Math.round(durationMs / 1000)
    : 0;

  if (subagent && (block.toolName === "Agent" || block.toolName === "get_subagent_result")) {
    return <SubagentRunRow run={subagent} onOpenSession={onOpenSession} />;
  }

  return (
    <div
      className="chat-tool-call"
      data-expanded={expanded || undefined}
      data-error={isError || undefined}
      style={{
        borderRadius: 7,
        overflow: "clip",
        fontSize: 12,
      }}
    >
      {/* ── Tool call header ── */}
      <div
        ref={toolHeaderRef}
        className={expanded ? "ui-sticky-collapse-header" : undefined}
        style={{
          display: "flex",
          alignItems: "stretch",
          minWidth: 0,
          ...(expanded ? { background: "var(--bg-panel)" } : {}),
        }}
      >
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => {
            if (expanded) holdToolPlace();
            setExpanded((v) => !v);
          }}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 7,
            flex: 1,
            minWidth: 0,
            padding: "6px 10px",
            background: "none",
            border: "none",
            color: "var(--text-muted)",
            cursor: "pointer",
            fontSize: 12,
            textAlign: "left",
          }}
        >
          <span className="chat-tool-name" style={{ fontFamily: "var(--font-mono)", fontWeight: 600, fontSize: 11, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {block.toolName}
          </span>
          <span style={{ color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 11, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1, minWidth: 0 }}>
            {isStreamingInput ? t("chat.generatingToolInput") : (deliveredImages.length === 0 || expanded) && getToolPreview(block)}
          </span>
          {duration > 0 && (
            <span style={{ fontSize: 11, color: "var(--text-dim)", flexShrink: 0, fontVariantNumeric: "tabular-nums" }}>{duration}s</span>
          )}
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--text-dim)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, transform: expanded ? "rotate(180deg)" : "none", transition: "transform 0.15s" }}>
            <polyline points="2 3.5 5 6.5 8 3.5" />
          </svg>
        </button>
      </div>

      {/* ── Expanded: input args or codemode script + nested tool calls ── */}
      {expanded && isCodemode && cmScript !== null && (
        <div className="border-t border-border bg-bg-subtle">
          {cmCalls.calls.length > 0 && (
            <ul className="space-y-1 border-b border-border px-2.5 py-2 text-[11px]" aria-label="Code mode tool calls">
              {cmCalls.omitted > 0 && (
                <li className="text-text-dim">… {cmCalls.omitted} earlier calls</li>
              )}
              {cmCalls.calls.map((call, index) => (
                <li key={call.id || `${call.name}-${index}`} className="flex flex-wrap items-center gap-1.5 font-mono">
                  <span
                    aria-hidden="true"
                    className={`inline-block h-1.5 w-1.5 rounded-full ${
                      call.status === "error" ? "bg-red-400" : call.status === "running" ? "bg-amber-400" : "bg-emerald-400"
                    }`}
                  />
                  <span className="font-semibold text-text">{call.name}</span>
                  {call.args && <span className="truncate text-text-dim">{call.args}</span>}
                  {call.durationMs !== undefined && <span className="text-text-dim">{formatCodemodeDuration(call.durationMs)}</span>}
                  {call.cost !== undefined && <span className="text-text-dim">{formatCodemodeCost(call.cost)}</span>}
                  {call.error && <span className="text-red-400">{call.error}</span>}
                </li>
              ))}
            </ul>
          )}
          <pre
            style={{
              margin: 0,
              padding: "8px 10px",
              color: "var(--text-muted)",
              fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
              lineHeight: 1.5,
              overflow: "auto",
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
            }}
          >
            {cmScript}
          </pre>
        </div>
      )}
      {expanded && !(isCodemode && cmScript !== null) && (isStreamingInput || !isEditTool) && (
        <pre
          style={{
            margin: 0,
            padding: "8px 10px",
            color: "var(--text-muted)",
            fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
            lineHeight: 1.5,
            overflow: "auto",
            background: "var(--bg-subtle)",
            borderTop: isError ? "1px solid rgba(248,113,113,0.25)" : "1px solid rgba(34,197,94,0.2)",
            whiteSpace: "pre-wrap",
            wordBreak: "break-all",
          }}
        >
          {getToolCallInputText(block)}
        </pre>
      )}

      {(resultImages.length > 0 || (expanded && result && !resultDiff)) && (
        <PairedResult
          text={resultText}
          images={resultImages}
          showText={expanded && !resultDiff && (!resultIsEmpty || resultImages.length === 0)}
          isEmpty={resultIsEmpty}
          isError={isError}
        />
      )}
      {expanded && resultDiff && <PairedDiffResult diff={resultDiff} />}
    </div>
  );
}

interface ResultDiff {
  text: string;
}

function PairedDiffResult({ diff }: {
  diff: ResultDiff;
}) {
  return (
    <div
      style={{
        borderTop: "1px solid rgba(34,197,94,0.15)",
        background: "var(--bg)",
      }}
    >
      <SplitPatchView text={diff.text} />
    </div>
  );
}

function SplitPatchView({ text }: { text: string }) {
  const { t } = useI18n();
  const files = useMemo(() => parseUnifiedPatch(text), [text]);
  if (!files) return <PatchTextView text={text} />;
  const showFileHeaders = files.length > 1;

  return (
    <div style={{ maxHeight: 560, overflowY: "auto", overflowX: "hidden", background: "var(--bg)" }}>
      {files.map((file, fileIndex) => (
        <div
          key={fileIndex}
          style={{
            minWidth: 0,
            borderTop: fileIndex === 0 ? "none" : "1px solid var(--border)",
            fontFamily: "var(--font-mono)",
            fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
            lineHeight: 1.55,
          }}
        >
          {showFileHeaders && (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)",
                position: "sticky",
                top: 0,
                zIndex: 1,
                background: "var(--bg-panel)",
                borderBottom: "1px solid var(--border)",
              }}
            >
               <SplitDiffHeader title={file.oldPath || t("i18n.before")} side="left" />
               <SplitDiffHeader title={file.newPath || t("i18n.after")} side="right" />
            </div>
          )}

          <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)" }}>
            {file.rows.map((row, rowIndex) => {
              if (row.type === "hunk") {
                return null;
              }

              return (
                <div key={rowIndex} style={{ display: "contents" }}>
                  <SplitDiffCellView cell={row.left} side="left" />
                  <SplitDiffCellView cell={row.right} side="right" />
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

function SplitDiffHeader({ title, side }: { title: string; side: "left" | "right" }) {
  return (
    <div
      title={title}
      style={{
        padding: "5px 10px",
        color: "var(--text-dim)",
        borderRight: side === "left" ? "1px solid var(--border)" : "none",
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
      }}
    >
      {title}
    </div>
  );
}

function SplitDiffCellView({ cell, side }: { cell: SplitDiffCell; side: "left" | "right" }) {
  const bg =
    cell.type === "added"
      ? "rgba(34,197,94,0.12)"
      : cell.type === "removed"
      ? "rgba(248,113,113,0.13)"
      : cell.type === "empty"
      ? "var(--bg-subtle)"
      : "transparent";
  const marker =
    cell.type === "added" ? "+" : cell.type === "removed" ? "-" : " ";
  const markerColor =
    cell.type === "added" ? "#22c55e" : cell.type === "removed" ? "#f87171" : "var(--text-dim)";

  return (
    <div
      style={{
        display: "flex",
        minWidth: 0,
        background: bg,
        borderRight: side === "left" ? "1px solid var(--border)" : "none",
      }}
    >
      <span
        style={{
          width: 42,
          padding: "0 6px",
          textAlign: "right",
          color: "var(--text-dim)",
          userSelect: "none",
          background: "var(--bg-panel)",
          borderRight: "1px solid var(--border)",
          flexShrink: 0,
        }}
      >
        {cell.lineNo ?? ""}
      </span>
      <span
        style={{
          width: 18,
          padding: "0 5px",
          color: markerColor,
          userSelect: "none",
          fontWeight: cell.type === "context" || cell.type === "empty" ? 400 : 700,
          flexShrink: 0,
        }}
      >
        {marker}
      </span>
      <span
        style={{
          flex: 1,
          minWidth: 0,
          padding: "0 10px 0 0",
          color: cell.type === "empty" ? "var(--text-dim)" : "var(--text)",
          whiteSpace: "pre-wrap",
          overflowWrap: "anywhere",
        }}
      >
        {cell.text || "\u00a0"}
      </span>
    </div>
  );
}

function PatchTextView({ text }: { text: string }) {
  const lines = text.split(/\r?\n/);

  return (
    <div style={{ maxHeight: 520, overflowY: "auto", overflowX: "hidden", fontFamily: "var(--font-mono)", fontSize: "calc(12px + var(--chat-font-size-offset, 0px))", lineHeight: 1.55, minWidth: 0 }}>
      {lines.map((line, i) => {
        const kind =
          line.startsWith("@@") ? "hunk" :
          line.startsWith("+") && !line.startsWith("+++") ? "added" :
          line.startsWith("-") && !line.startsWith("---") ? "removed" :
          "context";
        const bg =
          kind === "added" ? "rgba(34,197,94,0.12)" :
          kind === "removed" ? "rgba(248,113,113,0.13)" :
          kind === "hunk" ? "rgba(96,165,250,0.12)" :
          "transparent";
        const color =
          kind === "added" ? "#22c55e" :
          kind === "removed" ? "#f87171" :
          kind === "hunk" ? "var(--accent)" :
          "var(--text)";

        return (
          <div
            key={i}
            style={{
              display: "flex",
              background: bg,
              borderLeft: kind === "added"
                ? "3px solid #22c55e"
                : kind === "removed"
                ? "3px solid #f87171"
                : kind === "hunk"
                ? "3px solid var(--accent)"
                : "3px solid transparent",
            }}
          >
            <span
              style={{
                width: 48,
                padding: "0 8px",
                color: "var(--text-dim)",
                background: "var(--bg-panel)",
                borderRight: "1px solid var(--border)",
                textAlign: "right",
                userSelect: "none",
                flexShrink: 0,
              }}
            >
              {i + 1}
            </span>
            <span style={{ padding: "0 10px", whiteSpace: "pre-wrap", overflowWrap: "anywhere", color }}>
              {line || "\u00a0"}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function getResultDiff(result: ToolResultMessage): ResultDiff | null {
  const details = (result as ToolResultMessage & { details?: unknown }).details;
  if (!isRecord(details)) return null;

  const patch = typeof details.patch === "string" ? details.patch : null;
  if (patch) return { text: patch };

  const diff = typeof details.diff === "string" ? details.diff : null;
  if (diff) return { text: diff };

  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function formatToolPathPreview(rawPath: string): string {
  const pkgMatch = /(?:^|[\\/])\.pi[\\/]agent[\\/]npm[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)[\\/](.+)$/i.exec(rawPath);
  if (pkgMatch) {
    const tail = pkgMatch[2].split(/[\\/]/).filter(Boolean).pop() ?? pkgMatch[2];
    return `${pkgMatch[1]} · ${tail}`.slice(0, 120);
  }
  const skillMatch = /(?:^|[\\/])\.pi[\\/]agent[\\/]skills[\\/](.+)$/i.exec(rawPath);
  if (skillMatch) {
    return `skills · ${skillMatch[1].replace(/\\/g, "/")}`.slice(0, 120);
  }
  return rawPath.slice(0, 120);
}

export function formatToolErrorDisplay(text: string): { summary: string; details?: string } {
  const trimmed = text.trim();
  if (!trimmed) return { summary: "" };
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const firstMeaningful = lines.find((line) => !/^at\s+/.test(line)) ?? lines[0] ?? trimmed;
  const cleanedSummary = firstMeaningful.replace(
    /(?:[a-zA-Z]:\\|\/)[^\s"'`]*?[\\/]\.pi[\\/]agent[\\/]npm[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)(?:[\\/][^\s"'`]*)*/gi,
    (_match, pkg: string) => `[${pkg}]`,
  );
  const clipped = cleanedSummary.length > 220 ? `${cleanedSummary.slice(0, 217)}...` : cleanedSummary;
  const needsFold = lines.length > 1 || trimmed.length > 220 || clipped !== trimmed;
  return needsFold ? { summary: clipped, details: trimmed } : { summary: trimmed };
}

function PairedResult({ text, images, showText, isEmpty, isError }: {
  text: string;
  images: ImageContent[];
  showText: boolean;
  isEmpty: boolean;
  isError: boolean;
}) {
  const { t } = useI18n();
  const formattedError = isError && !isEmpty ? formatToolErrorDisplay(text) : null;
  return (
    <div
      style={{
        borderTop: `1px solid ${isError ? "rgba(248,113,113,0.3)" : "rgba(34,197,94,0.15)"}`,
        background: isError ? "rgba(248,113,113,0.04)" : "var(--bg-subtle)",
      }}
    >
      {images.length > 0 && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", padding: "10px", background: "var(--bg)" }}>
          {images.map((image, index) => {
            const src = imageSource(image);
            if (!src) return null;
            return (
              <ImagePreview
                key={`${src}-${index}`}
                src={src}
                style={{ maxWidth: "100%" }}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={src}
                  alt=""
                  loading="lazy"
                  style={{
                    display: "block",
                    maxWidth: `min(100%, ${IMAGE_THUMBNAIL_MAX_WIDTH}px)`,
                    maxHeight: IMAGE_THUMBNAIL_MAX_HEIGHT,
                    borderRadius: 6,
                    objectFit: "contain",
                    border: "1px solid var(--border)",
                  }}
                />
              </ImagePreview>
            );
          })}
        </div>
      )}
      {showText && formattedError?.details ? (
        <div style={{ padding: "8px 10px", background: "var(--bg)" }}>
          <div
            style={{
              color: "#f87171",
              fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
              lineHeight: 1.5,
              wordBreak: "break-word",
            }}
          >
            {formattedError.summary}
          </div>
          <details style={{ marginTop: 6 }}>
            <summary
              style={{
                cursor: "pointer",
                fontSize: 11,
                color: "var(--text-dim)",
                userSelect: "none",
              }}
            >
              {t("chat.toolErrorDetails")}
            </summary>
            <pre
              style={{
                margin: "6px 0 0",
                padding: "8px",
                borderRadius: 6,
                border: "1px solid rgba(248,113,113,0.2)",
                background: "var(--bg-subtle)",
                color: "#f87171",
                fontSize: "calc(11px + var(--chat-font-size-offset, 0px))",
                lineHeight: 1.45,
                overflow: "auto",
                maxHeight: 320,
                whiteSpace: "pre-wrap",
                wordBreak: "break-all",
              }}
            >
              {formattedError.details}
            </pre>
          </details>
        </div>
      ) : showText && (
        <pre
          style={{
            margin: 0,
            padding: "8px 10px",
            color: isError ? "#f87171" : (isEmpty ? "var(--text-dim)" : "var(--text-muted)"),
            fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
            lineHeight: 1.5,
            overflow: "auto",
            maxHeight: 400,
            background: "var(--bg)",
            whiteSpace: "pre-wrap",
            wordBreak: "break-all",
            fontStyle: isEmpty ? "italic" : "normal",
            opacity: isEmpty ? 0.6 : 1,
          }}
        >
           {isEmpty ? t("i18n.noOutput") : text}
        </pre>
      )}
    </div>
  );
}

function CompactionMessageView({ message }: { message: CustomMessage }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const parsedSummary = useMemo(
    () => open ? parseCompactionSummary(getMessageText(message.content)) : null,
    [message.content, open],
  );
  const time = formatTime(message.timestamp);

  return (
    <details className="chat-compaction" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="chat-compaction-toggle">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M4 5h16M8 9h8m-6 0v3m4-3v3m-6 3h8M4 19h16" />
        </svg>
        <span>{t("i18n.conversationCompacted")}</span>
        {time && <span className="chat-compaction-time">{time}</span>}
        <svg className="chat-compaction-chevron" width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <path d="m4 2.5 3.5 3.5L4 9.5" />
        </svg>
      </summary>
      {parsedSummary && (
        <div className="chat-compaction-body">
          <p className="chat-compaction-description">{t("i18n.compactionDescription")}</p>
          {parsedSummary.body ? (
            <MarkdownBody className="markdown-compaction-message">{parsedSummary.body}</MarkdownBody>
          ) : (
            <span className="chat-compaction-description">{t("i18n.noSummary")}</span>
          )}
          <CompactionFileMetadata readFiles={parsedSummary.readFiles} modifiedFiles={parsedSummary.modifiedFiles} />
        </div>
      )}
    </details>
  );
}

function CompactionFileMetadata({ readFiles, modifiedFiles }: { readFiles: string[]; modifiedFiles: string[] }) {
  const { t } = useI18n();
  const total = readFiles.length + modifiedFiles.length;
  if (total === 0) return null;

  const parts = [];
  if (readFiles.length > 0) parts.push(t("i18n.compactionReadCount", { count: readFiles.length }));
  if (modifiedFiles.length > 0) parts.push(t("i18n.compactionModifiedCount", { count: modifiedFiles.length }));

  return (
    <details className="compaction-file-details">
       <summary>{t("i18n.fileContext", { details: parts.join(" · ") })}</summary>
       {modifiedFiles.length > 0 && <CompactionFileList title={t("i18n.modifiedFiles")} files={modifiedFiles} />}
       {readFiles.length > 0 && <CompactionFileList title={t("i18n.readFiles")} files={readFiles} />}
    </details>
  );
}

function CompactionFileList({ title, files }: { title: string; files: string[] }) {
  return (
    <div className="compaction-file-section">
      <div className="compaction-file-title">{title}</div>
      <ul className="compaction-file-list">
        {files.map((file) => (
          <li key={file}>{file}</li>
        ))}
      </ul>
    </div>
  );
}

function CustomMessageView({ message, cwd, sessionId, onOpenFile }: { message: CustomMessage; cwd?: string; sessionId?: string; onOpenFile?: (filePath: string) => void }) {
  const { t } = useI18n();
  const isHiddenDisplay = message.display === false;
  const [contentExpanded, setContentExpanded] = useState(!isHiddenDisplay);
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const text = getMessageText(message.content);
  const images = getMessageImages(message.content);
  const hasDetails = message.details !== undefined;
  const detailsText = hasDetails ? safeJson(message.details) : "";
  const title = formatCustomType(message.customType);
  const time = formatTime(message.timestamp);

  const copyContent = () => {
    copyText(text || detailsText).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div style={{ marginBottom: 16 }}>
      <div
        style={{
          border: "1px solid var(--border)",
          borderRadius: 8,
          overflow: "hidden",
          background: isHiddenDisplay ? "var(--bg-subtle)" : "var(--bg)",
          opacity: isHiddenDisplay && !contentExpanded ? 0.82 : 1,
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "7px 10px",
            borderBottom: "1px solid var(--border)",
            background: "var(--bg-panel)",
            color: "var(--text-muted)",
            fontSize: 12,
          }}
        >
          <span style={{ color: "var(--text-muted)", fontFamily: "var(--font-mono)", fontSize: 11, fontWeight: 650 }}>
            {title}
          </span>
           {isHiddenDisplay && <span style={{ color: "var(--text-dim)", fontSize: 11 }}>{t("i18n.hiddenExtensionMessage")}</span>}
          {time && <span style={{ marginLeft: "auto", color: "var(--text-dim)", fontSize: 10 }}>{time}</span>}
        </div>

        {contentExpanded ? (
          <div style={{ padding: "6px 9px" }}>
            {images.length > 0 && (
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: text ? 8 : 0 }}>
                {images.map((img, i) => {
                  const src = imageSource(img);
                  if (!src) return null;
                  return (
                    <ImagePreview key={i} src={src}>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={src}
                        alt=""
                        style={{ maxWidth: 240, maxHeight: 240, borderRadius: 6, objectFit: "contain", display: "block", border: "1px solid var(--border)" }}
                      />
                    </ImagePreview>
                  );
                })}
              </div>
            )}
             {text ? <MarkdownBody className="markdown-custom-message" cwd={cwd} sessionId={sessionId} onOpenFile={onOpenFile}>{text}</MarkdownBody> : <span style={{ color: "var(--text-dim)", fontSize: 12 }}>{t("i18n.noMessage")}</span>}
          </div>
        ) : (
          <button
            onClick={() => setContentExpanded(true)}
            style={{
              display: "block",
              width: "100%",
              padding: "8px 10px",
              border: "none",
              background: "transparent",
              color: "var(--text-dim)",
              cursor: "pointer",
              fontSize: 12,
              textAlign: "left",
            }}
          >
             {text ? previewText(text) : t("i18n.showExtensionMessage")}
          </button>
        )}

        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "4px 9px",
            borderTop: "1px solid var(--border)",
            background: "var(--bg-subtle)",
          }}
        >
          {text || detailsText ? (
            <button
              onClick={copyContent}
              style={{
                padding: "3px 7px",
                border: "none",
                background: "none",
                color: copied ? "var(--accent)" : "var(--text-dim)",
                cursor: "pointer",
                fontSize: 11,
              }}
            >
               {copied ? t("i18n.copied") : t("i18n.copy")}
            </button>
          ) : null}
          {(hasDetails || isHiddenDisplay) && (
            <button
              onClick={() => {
                if (isHiddenDisplay) setContentExpanded((v) => !v);
                else setDetailsExpanded((v) => !v);
              }}
              style={{
                marginLeft: "auto",
                padding: "3px 7px",
                border: "none",
                background: "none",
                color: "var(--text-dim)",
                cursor: "pointer",
                fontSize: 11,
              }}
            >
              {isHiddenDisplay
                 ? (contentExpanded ? t("i18n.collapse") : t("i18n.expand"))
                 : (detailsExpanded ? t("i18n.hideDetails") : t("i18n.showDetails"))}
            </button>
          )}
        </div>

        {hasDetails && ((isHiddenDisplay && contentExpanded) || (!isHiddenDisplay && detailsExpanded)) && (
          <pre
            style={{
              margin: 0,
              padding: "9px 10px",
              borderTop: "1px solid var(--border)",
              background: "var(--bg)",
              color: "var(--text-muted)",
              fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
              lineHeight: 1.5,
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
              maxHeight: 360,
              overflow: "auto",
              fontFamily: "var(--font-mono)",
            }}
          >
            {detailsText}
          </pre>
        )}
      </div>
    </div>
  );
}

function getMessageText(content: CustomMessage["content"] | UserMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .filter((b): b is TextContent => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

function getMessageImages(content: CustomMessage["content"] | UserMessage["content"]): ImageContent[] {
  if (typeof content === "string") return [];
  return content.filter((b): b is ImageContent => b.type === "image");
}

export function getDeliveredToolImages(
  result: ToolResultMessage | undefined,
  toolName: string,
  cwd?: string,
  sessionId?: string,
): ImageContent[] {
  if (!result || result.isError || toolName !== "image_generate") return [];
  return getToolResultImages(result, toolName, cwd, sessionId);
}

function getToolResultImages(
  result: ToolResultMessage | undefined,
  toolName: string,
  cwd?: string,
  sessionId?: string,
): ImageContent[] {
  const contentImages = getMessageImages(result?.content ?? []).filter((image) => Boolean(imageSource(image)));
  if (!result || result.isError || toolName !== "image_generate" || !isRecord(result.details)) {
    return contentImages;
  }

  const detailImages = Array.isArray(result.details.images) ? result.details.images : [];
  const generated = detailImages.flatMap((value): ImageContent[] => {
    const detail = typeof value === "string" ? { path: value } : isRecord(value) ? value : null;
    if (!detail) return [];
    const mimeType = typeof detail.mimeType === "string" ? detail.mimeType : undefined;
    const rawSource = typeof detail.path === "string"
      ? detail.path.trim()
      : typeof detail.url === "string"
        ? detail.url.trim()
        : "";
    if (!rawSource || rawSource.startsWith("/api/")) return [];

    // Accept remote image URLs when a provider returns a URL instead of a
    // local output path. Restrict this to web URLs; arbitrary schemes from an
    // extension payload must never become browser navigation or image loads.
    if (/^https?:\/\//i.test(rawSource) || /^data:image\//i.test(rawSource)) {
      return [{
        type: "image",
        source: {
          type: "url",
          ...(mimeType ? { media_type: mimeType } : {}),
          url: rawSource,
        },
      } satisfies ImageContent];
    }

    // Local paths and file:// URLs go through the existing allow-list-backed
    // file API so the browser never receives a direct filesystem URL.
    const filePath = /^file:/i.test(rawSource)
      ? resolveLocalFileHref(rawSource, cwd)
      : resolveLocalFilePath(rawSource, cwd);
    if (!filePath) return [];
    return [{
      type: "image",
      source: {
        type: "url",
        ...(mimeType ? { media_type: mimeType } : {}),
        url: getFileApiUrl(filePath, "read", sessionId),
      },
    } satisfies ImageContent];
  });

  const seen = new Set<string>();
  return [...contentImages, ...generated].filter((image) => {
    const source = imageSource(image);
    if (!source || seen.has(source)) return false;
    seen.add(source);
    return true;
  });
}

function imageSource(img: ImageContent): string {
  const flat = img as unknown as { data?: string; mimeType?: string };
  if (img.source) {
    return img.source.type === "base64"
      ? `data:${img.source.media_type};base64,${img.source.data}`
      : img.source.url ?? "";
  }
  return flat.data ? `data:${flat.mimeType};base64,${flat.data}` : "";
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function getToolCallInputText(block: ToolCallContent): string {
  return block.rawInput ?? JSON.stringify(block.input, null, 2);
}

function formatCustomType(type: string): string {
  return type || "extension";
}

function previewText(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "Show extension message";
  return normalized.length > 140 ? `${normalized.slice(0, 140)}...` : normalized;
}


function getToolPreview(block: ToolCallContent): string {
  const input = block.input;
  if (!input || typeof input !== "object") return "";
  const keys = Object.keys(input);
  if (keys.length === 0) return "";

  // Common tool input patterns
  if ("command" in input) return String(input.command).slice(0, 120);
  if ("path" in input) return formatToolPathPreview(String(input.path));
  if ("file_path" in input) return formatToolPathPreview(String(input.file_path));
  if ("pattern" in input) return String(input.pattern).slice(0, 120);
  if ("query" in input) return String(input.query).slice(0, 120);

  const first = input[keys[0]];
  return String(first).slice(0, 120);
}

export function formatUsage(usage: {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: { total: number };
}, actualCost?: number): string {
  const parts = [];
  if (usage.input) parts.push(`${usage.input.toLocaleString()} in`);
  if (usage.output) parts.push(`${usage.output.toLocaleString()} out`);
  if (usage.cacheRead) parts.push(`${usage.cacheRead.toLocaleString()} cache R`);
  if (usage.cacheWrite) parts.push(`${usage.cacheWrite.toLocaleString()} cache W`);
  if (actualCost !== undefined) parts.push(formatUsdPrecise(actualCost));
  else if (usage.cost?.total) parts.push(formatUsdPrecise(usage.cost.total));
  return parts.join(" · ");
}

function BashExecutionView({ message, sessionId }: { message: BashExecutionMessage; sessionId?: string }) {
  const [fullOutput, setFullOutput] = useState<string | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);
  const [fullError, setFullError] = useState<string | null>(null);

  const isPending = !message.output && message.exitCode === undefined && !message.cancelled;
  const isError = message.cancelled || (message.exitCode !== undefined && message.exitCode !== 0);
  const fullOutputUrl = sessionId && message.fullOutputPath
    ? `/api/agent/${encodeURIComponent(sessionId)}/bash-output?path=${encodeURIComponent(message.fullOutputPath)}`
    : null;
  const showFullButton = message.truncated && fullOutputUrl && fullOutput === null;
  const displayOutput = fullOutput ?? message.output;

  async function loadFullOutput() {
    if (!fullOutputUrl) return;
    setLoadingFull(true);
    setFullError(null);
    try {
      const res = await fetch(fullOutputUrl);
      const d = await res.json() as { success?: boolean; data?: { output?: string }; error?: string };
      if (d.success) {
        setFullOutput(d.data?.output ?? "");
      } else {
        setFullError(d.error ?? "failed");
      }
    } catch (e) {
      setFullError(String(e));
    } finally {
      setLoadingFull(false);
    }
  }

  // Reuse the existing ToolCallBlock so user-run bash looks identical to an
  // agent-run bash tool call: same header, collapse behavior, result pane.
  // Synthesize an equivalent ToolCallContent + ToolResultMessage pair.
  const toolName = message.excludeFromContext ? "bash (local)" : "bash";
  const block: ToolCallContent = {
    type: "toolCall",
    toolCallId: `bash-${message.timestamp ?? ""}`,
    toolName,
    input: { command: message.command },
  };
  const result: ToolResultMessage | undefined = isPending
    ? undefined
    : {
        role: "toolResult",
        toolCallId: block.toolCallId,
        toolName,
        content: displayOutput ? [{ type: "text", text: displayOutput }] : [],
        isError,
        timestamp: message.timestamp,
      };

  return (
    <div style={{ margin: "6px 0" }}>
      <ToolCallBlock block={block} result={result} />
      {message.truncated && fullOutputUrl && (
        <div style={{ padding: "4px 10px", fontSize: 11, marginTop: -1 }}>
          {showFullButton && (
            <button
              onClick={loadFullOutput}
              disabled={loadingFull}
              style={{ background: "none", border: "none", color: "var(--accent)", cursor: loadingFull ? "default" : "pointer", fontSize: 11, padding: 0, textDecoration: "underline" }}
            >
              {loadingFull ? "loading…" : "view full output"}
            </button>
          )}
          <a
            href={`${fullOutputUrl}&download=1`}
            style={{ marginLeft: showFullButton ? 10 : 0, color: "var(--accent)", fontSize: 11, textDecoration: "underline" }}
          >
            download full output
          </a>
          {fullError && <span style={{ marginLeft: 6, color: "var(--text-dim)", fontSize: 11 }}>({fullError})</span>}
        </div>
      )}
    </div>
  );
}
