"use client";

import { useState, useCallback, useRef, useEffect, useLayoutEffect, useMemo, useReducer } from "react";
import type {
  AgentMessage,
  BlockingExtensionUiRequest,
  ExtensionStatusItem,
  ExtensionUiAnswer,
  ExtensionUiRequest,
  ExtensionWidgetItem,
  SessionContext,
  SessionInfo,
  SessionTreeNode,
  ToolResultMessage,
  UserMessage,
} from "@/lib/types";
import { isBlockingExtensionUiRequest } from "@/lib/browser-notifications";
import { extensionUiQueueReducer } from "./extension-ui-queue";
import { normalizeToolCalls } from "@/lib/normalize";
import { AgentCommandError, isPromptRejectedError, sendAgentCommand } from "@/lib/agent-client";
import { clearDraft, rekeyDraft, restoreDraftSubmission, toChatDraftImage, type ChatDraft, type ChatDraftImage } from "@/lib/draft-store";
import type { QueueAction, QueuedMessages } from "@/lib/agent-input-queue";
import { appendFileAttachmentPaths } from "@/lib/file-attachments";
import { appendImageAttachmentPaths } from "@/lib/file-fuzzy";
import { withProjectQuery } from "@/lib/file-paths";
import type { AttachedImage } from "@/lib/image-attachments";
import { getPreferredToolPreset, setPreferredToolPreset } from "@/lib/tool-preset-preference";
import { getPresetFromToolNames, getToolNamesForPreset, type ToolEntry, type ToolPreset } from "@/lib/tool-presets";
import { useI18n } from "@/hooks/useI18n";
import type { SubagentMode } from "@/lib/subagent-mode";
import type { SubagentToolDetails } from "@/lib/subagent-extension";
import type { SessionStatsInfo } from "@/lib/pi-types";
import { mergeSessionStats, type SessionFileStats } from "@/lib/session-stats";
import { reconcileDeliveredUserMessage } from "@/lib/prompt-recovery";
import { AgentEventConnection } from "@/lib/agent-event-connection";
import { getToolExecutionProgress } from "@/lib/tool-execution-progress";
import type { RunActivity } from "@/lib/session-timing";
import { resolveThinkingLevelOption, type ThinkingLevelOption } from "@/lib/model-capabilities";
import { isWorkMode, type WorkMode } from "@/lib/prompt-presets";
import type { ComputerUseApprovalPolicy } from "@/lib/computer-use-approval-policy";
import type { SessionGoal, SessionGoalAction } from "@/lib/session-goal-types";
import type { SessionWorkMode } from "@/lib/session-work-mode";
import {
  CHAT_SCROLL_REATTACH_TOLERANCE,
  CHAT_SCROLL_TAIL_TOLERANCE,
  getLiveFollowAttached,
  mergeLoadedSessionContext,
} from "@/lib/chat-lazy-load";
import {
  INITIAL_STREAMING_STATE,
  streamReducer,
  type ClientAssistantMessageEvent,
} from "@/lib/streaming-message";

export interface SessionData {
  workMode?: WorkMode;
  pendingWorkMode?: WorkMode | null;
  workModeRevision?: number;
  sessionId: string;
  filePath: string;
  totalActiveMs: number;
  tree: SessionTreeNode[];
  leafId: string | null;
  toolNames?: string[];
  context: SessionContext;
  /** Cumulative usage over ALL session-file entries (incl. compacted history). */
  stats?: SessionFileStats;
}

interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

interface CompactCommandResult {
  tokensBefore?: number;
  estimatedTokensAfter?: number;
}

interface LastAssistantTextResponse {
  text?: string;
}

type AgentStateResponse = Partial<SessionWorkMode> & {
  model?: { provider: string; id: string };
  contextUsage?: { percent: number | null; contextWindow: number; tokens: number | null } | null;
  systemPrompt?: string;
  thinkingLevel?: string;
  isStreaming?: boolean;
  computerUseApprovalPolicy?: ComputerUseApprovalPolicy;
  isPromptRunning?: boolean;
  isBashRunning?: boolean;
  isCompacting?: boolean;
  runActivity?: RunActivity;
  extensionStatuses?: ExtensionStatusItem[];
  extensionWidgets?: ExtensionWidgetItem[];
  queuedMessages?: Partial<QueuedMessages> | null;
};

function normalizeQueuedMessages(q?: Partial<QueuedMessages> | null): QueuedMessages {
  return { steering: q?.steering ?? [], followUp: q?.followUp ?? [], items: q?.items };
}

type ExtensionUiDialogRequest = Exclude<BlockingExtensionUiRequest, { method: "custom" }>;
type ExtensionUiCustomRequest = Extract<ExtensionUiRequest, { method: "custom" }>;
export type NoticeType = "info" | "success" | "warning" | "error";

export type NoticeItem = {
  id: string;
  message: string;
  type: NoticeType;
  exiting?: boolean;
};

type NoticeState = {
  visible: NoticeItem[];
  pending: NoticeItem[];
};

type NoticeAction =
  | { type: "add"; notice: NoticeItem }
  | { type: "mark_oldest_exiting" }
  | { type: "remove"; id: string };

export type AgentPhase =
  | { kind: "waiting_model" }
  | { kind: "waiting_subagents" }
  | { kind: "running_command" }
  | { kind: "running_tools"; tools: { id: string; name: string; progress?: string }[] }
  | null;

type RunClock = Pick<RunActivity, "startedAt" | "lastActivityAt"> & { authoritative: boolean };

function clearModelActivityPhase(phase: AgentPhase): AgentPhase {
  return phase?.kind === "running_tools" ? phase : null;
}

export interface CompactResultInfo {
  reason: "manual" | "threshold" | "overflow" | "auto" | string;
  tokensBefore: number;
  estimatedTokensAfter: number;
}

export interface SlashCommandInfo {
  name: string;
  description?: string;
  source: "extension" | "prompt" | "skill";
  sourceInfo?: {
    path: string;
    source: string;
    scope: "user" | "project" | "temporary";
    origin: "package" | "top-level";
    baseDir?: string;
  };
}

export type BuiltinSlashCommandResult =
  | { handled: false }
  | { handled: true; message?: string; error?: string; action?: "openSessionStats" | "openMcpSettings" };

export interface UseAgentSessionOptions {
  session: SessionInfo | null;
  sessionRunning?: boolean;
  newSessionCwd: string | null;
  projectId?: string | null;
  savedCwdOutsideProject?: boolean;
  newSessionDraftKey: string | null;
  onAgentEnd?: () => void;
  onAttentionNeeded?: (request: BlockingExtensionUiRequest) => void;
  onSessionCreated?: (session: SessionInfo, sourceDraftKey: string) => void;
  onSessionForked?: (newSessionId: string) => void;
  modelsRefreshKey?: number;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  onSystemToolsChange?: (tools: ToolEntry[] | null) => void;
  /** Registers an action that lazily starts the session and loads its prompt and tools. */
  onSystemInfoLoaderChange?: (loader: (() => Promise<void>) | null) => void;
  onSessionStatsPanelOpen?: () => void;
  onOpenMcpSettings?: () => void;
  setToolPreset?: (preset: ToolPreset) => void;
  deferInitialScroll?: boolean;
  subagentMode?: SubagentMode;
  composerWorkMode?: SessionData["workMode"];
  computerUseApprovalPolicy?: ComputerUseApprovalPolicy;
  previewOnly?: boolean;
  beforePrompt?: () => Promise<void>;
}

const PROMPT_SETTLE_INITIAL_DELAY_MS = 800;
const PROMPT_SETTLE_POLL_MS = 600;
const PROMPT_SETTLE_MAX_MS = 20_000;
const EVENT_STREAM_IDLE_GRACE_MS = 30_000;
const AGENT_STATE_RECONCILE_MS = 15_000;
const BASH_STATE_RECONCILE_MS = 1_000;
const EVENT_STREAM_READY_TIMEOUT_MS = 60_000;
const EVENT_STREAM_RECONNECT_DELAY_MS = 1_000;
const SESSION_LEASE_RENEW_INTERVAL_MS = 30_000;
// Retry temporary model-list failures without requiring a page refresh.
const MODELS_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];
const MAX_NOTICES = 5;
const NOTICE_VISIBLE_MS = 5000;
const NOTICE_EXIT_ANIMATION_MS = 180;
function createNoticeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function markOldestNoticeExiting(notices: NoticeItem[]): NoticeItem[] {
  const index = notices.findIndex((notice) => !notice.exiting);
  if (index === -1) return notices;
  return notices.map((notice, i) => (
    i === index ? { ...notice, exiting: true } : notice
  ));
}

function fillPendingNotices(visible: NoticeItem[], pending: NoticeItem[]): NoticeState {
  let nextVisible = visible;
  let nextPending = pending;
  while (nextPending.length > 0 && nextVisible.length < MAX_NOTICES) {
    const [next, ...rest] = nextPending;
    nextVisible = [...nextVisible, next];
    nextPending = rest;
  }
  if (nextPending.length > 0 && !nextVisible.some((notice) => notice.exiting)) {
    nextVisible = markOldestNoticeExiting(nextVisible);
  }
  return { visible: nextVisible, pending: nextPending };
}

function noticeReducer(state: NoticeState, action: NoticeAction): NoticeState {
  switch (action.type) {
    case "add": {
      if (state.visible.some((notice) => notice.exiting) || state.visible.length >= MAX_NOTICES) {
        return {
          visible: state.visible.some((notice) => notice.exiting)
            ? state.visible
            : markOldestNoticeExiting(state.visible),
          pending: [...state.pending, action.notice],
        };
      }
      return { ...state, visible: [...state.visible, action.notice] };
    }
    case "mark_oldest_exiting":
      return { ...state, visible: markOldestNoticeExiting(state.visible) };
    case "remove": {
      const visible = state.visible.filter((notice) => notice.id !== action.id);
      return fillPendingNotices(visible, state.pending);
    }
    default:
      return state;
  }
}

function readCompactResult(result: unknown, reason: string): CompactResultInfo | null {
  if (!result || typeof result !== "object") return null;
  const r = result as CompactCommandResult;
  if (typeof r.tokensBefore !== "number" || typeof r.estimatedTokensAfter !== "number") return null;
  return { reason, tokensBefore: r.tokensBefore, estimatedTokensAfter: r.estimatedTokensAfter };
}

export interface ChatInputHandle {
  insertText: (text: string) => void;
  insertIfEmpty: (content: string) => void;
  replaceMessage: (message: UserMessage) => void;
  rekeyDraft: (previousKey: string, nextKey: string) => void;
  restoreSubmission: (text: string, images?: ChatDraftImage[], targetDraftKey?: string, filePaths?: string[]) => void;
}

type SelectedModel = { provider: string; modelId: string };
type ModelEntry = { id: string; name: string; provider: string; providerDisplayName?: string };
type ModelsResponse = {
  models: Record<string, string>;
  modelList?: ModelEntry[];
  defaultModel?: SelectedModel | null;
  thinkingLevels?: Record<string, string[]>;
  thinkingLevelMaps?: Record<string, Record<string, string | null>>;
  thinkingLevelPins?: Record<string, string>;
  modelError?: string;
  modelScopeWarnings?: string[];
};

type SlashCommandsResponse = {
  commands?: SlashCommandInfo[];
};

export function useAgentSession(opts: UseAgentSessionOptions) {
  const { t } = useI18n();
  const { subagentMode, composerWorkMode, computerUseApprovalPolicy, previewOnly, beforePrompt } = opts;
  const {
    session, newSessionCwd, projectId, savedCwdOutsideProject, newSessionDraftKey, onAgentEnd, onAttentionNeeded, onSessionCreated, onSessionForked,
    modelsRefreshKey, onBranchDataChange, onSystemPromptChange, onSystemToolsChange, onSystemInfoLoaderChange, onSessionStatsPanelOpen, onOpenMcpSettings,
  } = opts;

  const standalone = projectId === null;
  const isNew = session === null && (newSessionCwd !== null || standalone);
  const createdCwdRef = useRef<string | null>(null);

  const [data, setData] = useState<SessionData | null>(null);
  const [goalState, setGoalState] = useState<{ sid: string; goal: SessionGoal | null } | null>(null);
  const [goalLoadError, setGoalLoadError] = useState(false);
  const [loading, setLoading] = useState(!isNew);
  const [error, setError] = useState<string | null>(null);
  const [activeLeafId, setActiveLeafId] = useState<string | null>(null);
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [liveSubagents, setLiveSubagents] = useState<Map<string, SubagentToolDetails>>(() => new Map());
  const [activeToolResults, setActiveToolResults] = useState<Map<string, ToolResultMessage>>(new Map());
  const [entryIds, setEntryIds] = useState<string[]>([]);
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);
  const loadedContextRef = useRef<Pick<SessionData, "sessionId" | "context"> | null>(null);
  const contextBranchRef = useRef({ pending: false });
  const sessionLoadSequenceRef = useRef({ next: 0, applied: 0 });
  const [hasEarlierMessages, setHasEarlierMessages] = useState(false);
  const [streamState, dispatch] = useReducer(streamReducer, INITIAL_STREAMING_STATE);
  const [agentRunning, setAgentRunning] = useState(false);
  const [activeComputerUseApprovalPolicy, setActiveComputerUseApprovalPolicy] = useState<ComputerUseApprovalPolicy | null>(null);
  const [bashRunning, setBashRunning] = useState(false);
  const [pendingBash, setPendingBash] = useState<{ command: string; excludeFromContext: boolean } | null>(null);
  const [modelNames, setModelNames] = useState<Record<string, string>>({});
  const [modelList, setModelList] = useState<ModelEntry[]>([]);
  const [modelError, setModelError] = useState<string | null>(null);
  const [modelScopeWarnings, setModelScopeWarnings] = useState<string[]>([]);
  const [modelThinkingLevels, setModelThinkingLevels] = useState<Record<string, string[]>>({});
  const [modelThinkingLevelMaps, setModelThinkingLevelMaps] = useState<Record<string, Record<string, string | null>>>({});
  const [newSessionModel, setNewSessionModel] = useState<SelectedModel | null>(null);
  const [newSessionDefaultModel, setNewSessionDefaultModel] = useState<SelectedModel | null>(null);
  const [toolPreset, setToolPreset] = useState<ToolPreset>(standalone ? "none" : "default");
  const [toolPresetChanging, setToolPresetChanging] = useState(false);
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevelOption>("auto");
  const [retryInfo, setRetryInfo] = useState<{ attempt: number; maxAttempts: number; errorMessage?: string } | null>(null);
  const [contextUsage, setContextUsage] = useState<{ percent: number | null; contextWindow: number; tokens: number | null } | null>(null);
  const [systemPrompt, setSystemPrompt] = useState<string | null>(null);
  const [forkingEntryId, setForkingEntryId] = useState<string | null>(null);
  const [currentModelOverride, setCurrentModelOverride] = useState<{ provider: string; modelId: string } | null>(null);
  const [liveModel, setLiveModel] = useState<{ provider: string; modelId: string } | null>(null);
  const [pendingModel, setPendingModel] = useState<{ provider: string; modelId: string } | null>(null);
  const [modelSwitching, setModelSwitching] = useState(false);
  const [isCompacting, setIsCompacting] = useState(false);
  const [compactError, setCompactError] = useState<string | null>(null);
  const [compactResult, setCompactResult] = useState<CompactResultInfo | null>(null);
  const [agentPhase, setAgentPhase] = useState<AgentPhase>(null);
  const [runClock, setRunClock] = useState<RunClock | null>(null);
  const [promptAnchorActive, setPromptAnchorActive] = useState(false);
  const [slashCommands, setSlashCommands] = useState<SlashCommandInfo[]>([]);
  const [slashCommandsLoading, setSlashCommandsLoading] = useState(false);
  const [availableTools, setAvailableTools] = useState<ToolEntry[]>([]);
  const [noticeState, dispatchNotice] = useReducer(noticeReducer, { visible: [], pending: [] });
  const [sessionStatsOverride, setSessionStatsOverride] = useState<SessionStatsInfo | null>(null);
  const [extensionUiQueue, dispatchExtensionUi] = useReducer(extensionUiQueueReducer, new Map());
  const currentExtensionUi = extensionUiQueue.values().next().value;
  const extensionDialog = currentExtensionUi?.method === "custom" ? undefined : currentExtensionUi;
  const extensionCustomUi = currentExtensionUi?.method === "custom" ? currentExtensionUi : undefined;
  const pendingExtensionAnswers = useRef(new Set<string>());
  const [extensionStatuses, setExtensionStatuses] = useState<ExtensionStatusItem[]>([]);
  const [extensionWidgets, setExtensionWidgets] = useState<ExtensionWidgetItem[]>([]);
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessages>({ steering: [], followUp: [] });

  const eventConnectionRef = useRef<AgentEventConnection | null>(null);
  const eventStreamGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const eventStreamGraceGenerationRef = useRef(0);
  const eventStreamGraceActiveRef = useRef(false);
  const sessionIdRef = useRef<string | null>(session?.id ?? null);
  const forkPendingRef = useRef(false);
  const sessionPropIdRef = useRef<string | null>(session?.id ?? null);
  const agentRunningRef = useRef(false);
  const runClockRef = useRef<RunClock | null>(null);
  const publishedActivityAtRef = useRef(0);
  const settledRunStartedAtRef = useRef(0);
  const sdkAgentActiveRef = useRef(false);
  const rpcPromptPendingRef = useRef(false);
  const notifiedPromptRunIdRef = useRef(-1);
  const bashRunningRef = useRef(false);
  const bashRecoveryIdRef = useRef(0);
  const handleAgentEventRef = useRef<((event: AgentEvent) => void) | null>(null);
  const readAfterReattachRef = useRef<((sid: string) => void) | null>(null);
  const initialScrollDoneRef = useRef(Boolean(opts.deferInitialScroll));
  const lastUserMsgRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollToUserRef = useRef(false);
  const isNearBottomRef = useRef(true);
  const previousScrollTopRef = useRef(0);
  const liveFollowFrameRef = useRef<number | null>(null);
  const executeBashRef = useRef<(command: string, excludeFromContext: boolean) => Promise<void> | undefined>(undefined);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const ensuringNewSessionRef = useRef<Promise<string | null> | null>(null);
  const newSessionPromotedRef = useRef(false);
  const newSessionModelOverrideRef = useRef<SelectedModel | null>(null);
  const thinkingLevelOverrideRef = useRef<ThinkingLevelOption | null>(null);
  const pendingThinkingChangeRef = useRef<Promise<void> | null>(null);
  const toolPresetChangePendingRef = useRef(false);
  const pendingWorkModeChangeRef = useRef<Promise<void> | null>(null);
  const pendingGoalChangeRef = useRef<Promise<string> | null>(null);
  const workModeRef = useRef<{ sid: string; state: SessionWorkMode } | null>(null);
  const thinkingChangeVersionRef = useRef(0);
  const promptRunIdRef = useRef(0);
  const optimisticUserMessageRef = useRef<UserMessage | null>(null);
  const modelSwitchPendingRef = useRef(false);
  const draftKeyAliasesRef = useRef(new Map<string, string>());
  const sessionHookMountedRef = useRef(true);

  sessionPropIdRef.current = session?.id ?? null;

  if (!eventConnectionRef.current) {
    eventConnectionRef.current = new AgentEventConnection({
      createSource: (sid) => new EventSource(`/api/agent/${encodeURIComponent(sid)}/events${previewOnly ? "?observe=1" : ""}`),
      onEvent: (event) => handleAgentEventRef.current?.(event as AgentEvent),
      shouldMaintain: (sid) => (
        sessionHookMountedRef.current
        && sessionIdRef.current === sid
        && (
          agentRunningRef.current
          || eventStreamGraceActiveRef.current
          || sessionPropIdRef.current === sid
        )
      ),
      readinessTimeoutMs: EVENT_STREAM_READY_TIMEOUT_MS,
      reconnectDelayMs: EVENT_STREAM_RECONNECT_DELAY_MS,
      onResumed: (sid) => readAfterReattachRef.current?.(sid),
      onUnexpectedError: (error) => {
        console.error("Failed to maintain the agent event stream:", error);
      },
    });
  }

  const setToolPresetState = opts.setToolPreset ?? setToolPreset;
  const existingSessionId = session?.id;
  const sessionGoal = goalState?.sid === (existingSessionId ?? sessionIdRef.current) ? goalState?.goal ?? null : null;
  const goalsEnabled = !previewOnly && session?.relation?.kind !== "subagent";
  const goalLoading = Boolean(existingSessionId && goalState?.sid !== existingSessionId);

  const updateGoalState = useCallback((sid: string, goal: SessionGoal | null) => {
    if (!sessionHookMountedRef.current || sessionIdRef.current !== sid) return;
    setGoalState((current) => current?.sid === sid && (current.goal?.revision ?? 0) > (goal?.revision ?? 0)
      ? current : { sid, goal });
    setGoalLoadError(false);
  }, []);

  const loadGoal = useCallback(async (signal?: AbortSignal, sid = existingSessionId) => {
    if (!goalsEnabled || !sid || sessionIdRef.current !== sid) return;
    setGoalLoadError(false);
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/goal`, { cache: "no-store", signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { goal } = await res.json() as { goal: SessionGoal | null };
      if (!signal?.aborted) updateGoalState(sid, goal);
    } catch {
      if (!signal?.aborted && sessionHookMountedRef.current && sessionIdRef.current === sid) {
        setGoalLoadError(true);
      }
    }
  }, [existingSessionId, goalsEnabled, updateGoalState]);

  useEffect(() => {
    const controller = new AbortController();
    void loadGoal(controller.signal);
    return () => controller.abort();
  }, [loadGoal]);

  useLayoutEffect(() => {
    if (!isNew || sessionIdRef.current) return;
    setToolPresetState(standalone ? "none" : getPreferredToolPreset());
  }, [isNew, standalone, setToolPresetState]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const container = scrollContainerRef.current;
    if (!container) return;
    // Scroll the chat container itself instead of scrolling a sentinel element
    // into view: that propagates to every scrollable ancestor, and on mobile
    // the keyboard-shifted document layer visibly jumps the whole app while
    // streaming content follows the tail.
    container.scrollTo({ top: container.scrollHeight, behavior });
    previousScrollTopRef.current = container.scrollTop;
  }, []);

  const currentModel = currentModelOverride ?? liveModel ?? data?.context.model ?? pendingModel ?? null;
  const displayModel = isNew
    ? (newSessionModel ?? newSessionDefaultModel)
    : currentModel ?? (data?.context.messages.length === 0 ? newSessionDefaultModel : null);
  const composerDraftKey = session?.id ?? newSessionDraftKey ?? undefined;

  const syncLiveModel = useCallback((state?: AgentStateResponse) => {
    setLiveModel(state?.model
      ? { provider: state.model.provider, modelId: state.model.id }
      : null);
  }, []);

  const publishRunClock = useCallback((clock: RunClock | null) => {
    runClockRef.current = clock;
    publishedActivityAtRef.current = clock?.lastActivityAt ?? 0;
    setRunClock(clock);
  }, []);

  const syncRunActivity = useCallback((activity?: RunActivity, fallback: "waiting_model" | "running_command" = "waiting_model") => {
    const current = runClockRef.current;
    if (activity && activity.startedAt <= settledRunStartedAtRef.current) return false;
    if (activity && current?.authoritative && (
      activity.startedAt < current.startedAt
      || (activity.startedAt === current.startedAt && activity.lastActivityAt < current.lastActivityAt)
    )) return true;

    if (activity) {
      if (!current?.authoritative || current.startedAt !== activity.startedAt || current.lastActivityAt !== activity.lastActivityAt) {
        publishRunClock({ startedAt: activity.startedAt, lastActivityAt: activity.lastActivityAt, authoritative: true });
      }
    } else if (!current) {
      const now = Date.now();
      publishRunClock({ startedAt: now, lastActivityAt: now, authoritative: false });
    }

    setAgentPhase((previous) => {
      if (!activity && previous?.kind === "running_tools") return previous;
      if (activity?.waitingForSubagents) {
        return previous?.kind === "waiting_subagents" ? previous : { kind: "waiting_subagents" };
      }
      const tools = activity?.tools;
      if (!tools?.length) return previous?.kind === fallback ? previous : { kind: fallback };
      const previousTools = previous?.kind === "running_tools" ? previous.tools : [];
      if (tools.length === previousTools.length && tools.every((tool, i) =>
        tool.id === previousTools[i].id && tool.name === previousTools[i].name)) return previous;
      return { kind: "running_tools", tools: tools.map((tool) => ({
        ...tool, progress: previousTools.find(({ id }) => id === tool.id)?.progress,
      })) };
    });
    return true;
  }, [publishRunClock]);

  const touchRunActivity = useCallback((activityAt: unknown) => {
    const current = runClockRef.current;
    if (!current || typeof activityAt !== "number" || !Number.isFinite(activityAt)
      || activityAt <= current.lastActivityAt) return;
    const next = { ...current, lastActivityAt: activityAt };
    runClockRef.current = next;
    // Model deltas can arrive much faster than the visible one-second counter.
    if (activityAt - publishedActivityAtRef.current >= 1_000) publishRunClock(next);
  }, [publishRunClock]);

  const resolveComposerDraftKey = useCallback((key: string | undefined) => {
    if (!key) return undefined;
    let resolved = key;
    const visited = new Set<string>();
    while (!visited.has(resolved)) {
      visited.add(resolved);
      const next = draftKeyAliasesRef.current.get(resolved);
      if (!next) break;
      resolved = next;
    }
    return resolved;
  }, []);

  const restoreSubmission = useCallback((
    text: string,
    images: ChatDraftImage[] | undefined,
    targetDraftKey: string | undefined,
    filePaths?: string[],
  ) => {
    const draftImages = images?.map(toChatDraftImage);
    const destinationDraftKey = resolveComposerDraftKey(targetDraftKey);
    if (
      !sessionHookMountedRef.current
      && !newSessionPromotedRef.current
      && targetDraftKey === newSessionDraftKey
    ) return;
    const input = opts.chatInputRef?.current;
    if (input) {
      input.restoreSubmission(text, draftImages, destinationDraftKey, filePaths);
    } else if (destinationDraftKey) {
      restoreDraftSubmission(destinationDraftKey, text, draftImages, filePaths);
    }
  }, [newSessionDraftKey, opts.chatInputRef, resolveComposerDraftKey]);

  const sessionStats = useMemo(() => {
    if (sessionStatsOverride) {
      return {
        ...sessionStatsOverride,
        totalActiveMs: data?.totalActiveMs,
        ...(contextUsage ? { contextUsage } : {}),
      };
    }
    const fileStats = data?.stats;
    const stats = mergeSessionStats(fileStats, data?.context.messages ?? [], messages);
    if (stats.tokens.total === 0 && messages.length === 0 && !fileStats) return null;
    return {
      sessionFile: data?.filePath || undefined,
      sessionId: sessionIdRef.current ?? session?.id ?? "",
      sessionName: session?.name,
      ...stats,
      totalActiveMs: data?.totalActiveMs,
      ...(contextUsage ? { contextUsage } : {}),
    } satisfies SessionStatsInfo;
  }, [messages, sessionStatsOverride, contextUsage, data?.context.messages, data?.filePath, data?.totalActiveMs, data?.stats, session?.id, session?.name]);

  const updateWorkMode = useCallback((sid: string, state: SessionWorkMode) => {
    if (sessionIdRef.current !== sid) return;
    const previous = workModeRef.current?.sid === sid ? workModeRef.current.state : undefined;
    if (previous && (previous.workModeRevision > state.workModeRevision
      || (previous.workModeRevision === state.workModeRevision && previous.workMode === state.workMode
        && previous.pendingWorkMode === state.pendingWorkMode))) return;
    workModeRef.current = { sid, state };
    setData((current) => current?.sessionId === sid ? { ...current, ...state } : current);
  }, []);

  const syncLiveWorkMode = useCallback((sid: string, state?: Partial<SessionWorkMode>) => {
    if (!state || !isWorkMode(state.workMode) || (state.pendingWorkMode !== null && !isWorkMode(state.pendingWorkMode))
      || typeof state.workModeRevision !== "number" || !Number.isSafeInteger(state.workModeRevision)) return;
    updateWorkMode(sid, {
      workMode: state.workMode, pendingWorkMode: state.pendingWorkMode, workModeRevision: state.workModeRevision,
    });
  }, [updateWorkMode]);

  const loadSession = useCallback(async (sid: string, showLoading = false, includeState = false) => {
    let messagesLoaded = false;
    const branch = contextBranchRef.current;
    const sequence = ++sessionLoadSequenceRef.current.next;
    try {
      if (showLoading) setLoading(true);
      const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1" });
      const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}?${params}`);
      if (sessionIdRef.current !== sid || branch !== contextBranchRef.current || branch.pending
        || sequence < sessionLoadSequenceRef.current.applied) return null;
      if (res.status === 404) {
        if (showLoading) {
          loadedContextRef.current = null;
          setData(null);
          setActiveLeafId(null);
          setMessages([]);
          setEntryIds([]);
          setHistoryCursor(null);
          setHasEarlierMessages(false);
          setError(null);
        }
        return null;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as SessionData;
      if (sessionIdRef.current !== sid || !sessionHookMountedRef.current
        || branch !== contextBranchRef.current || branch.pending || sequence < sessionLoadSequenceRef.current.applied) return null;
      sessionLoadSequenceRef.current.applied = sequence;
      const loaded = loadedContextRef.current;
      if (!showLoading && loaded?.sessionId === sid) d.context = mergeLoadedSessionContext(loaded.context, d.context);
      loadedContextRef.current = d;
      if (d.workMode !== undefined) {
        updateWorkMode(sid, {
          workMode: d.workMode,
          pendingWorkMode: d.pendingWorkMode ?? null,
          workModeRevision: d.workModeRevision ?? 0,
        });
      }
      if (workModeRef.current?.sid === sid) Object.assign(d, workModeRef.current.state);
      setData(d);
      setActiveLeafId(d.leafId);
      setMessages(d.context.messages);
      setEntryIds(d.context.entryIds ?? []);
      setHistoryCursor(d.context.oldestEntryId);
      setHasEarlierMessages(d.context.hasMore);
      setToolPresetState(d.toolNames !== undefined ? getPresetFromToolNames(d.toolNames) : "default");
      setCurrentModelOverride((current) => modelSwitchPendingRef.current ? current : null);
      setError(null);
      setThinkingLevel((d.context.thinkingLevel as ThinkingLevelOption | undefined) ?? "auto");

      messagesLoaded = true;
      if (showLoading && !includeState) setLoading(false);
      if (!includeState) return null;

      try {
        const stateRes = await fetch(`/api/sessions/${encodeURIComponent(sid)}/state`);
        if (!stateRes.ok) throw new Error(`HTTP ${stateRes.status}`);
        const agentState = await stateRes.json() as { running: boolean; state?: AgentStateResponse };
        if (sessionIdRef.current !== sid) return null;

        const liveState = agentState.state;
        setActiveComputerUseApprovalPolicy(liveState?.computerUseApprovalPolicy ?? null);
        syncLiveModel(liveState);
        syncLiveWorkMode(sid, liveState);
        if (liveState) {
          if (liveState.contextUsage !== undefined) setContextUsage(liveState.contextUsage ?? null);
          if (liveState.systemPrompt !== undefined) setSystemPrompt(liveState.systemPrompt ?? null);
          if (liveState.thinkingLevel !== undefined) setThinkingLevel((liveState.thinkingLevel as ThinkingLevelOption) ?? "auto");
          if (liveState.extensionStatuses !== undefined) setExtensionStatuses(liveState.extensionStatuses ?? []);
          if (liveState.extensionWidgets !== undefined) setExtensionWidgets(liveState.extensionWidgets ?? []);
          if (liveState.queuedMessages !== undefined) setQueuedMessages(normalizeQueuedMessages(liveState.queuedMessages));
        } else if (!agentState.running) {
          setQueuedMessages({ steering: [], followUp: [] });
        }
        return agentState;
      } catch (e) {
        console.error("Failed to load agent state:", e);
        return null;
      }
    } catch (e) {
      setError(String(e));
      return null;
    } finally {
      if (showLoading && !messagesLoaded) setLoading(false);
    }
  }, [setToolPresetState, syncLiveModel, syncLiveWorkMode, updateWorkMode]);

  const loadContext = useCallback(async (sid: string, leafId: string | null, before?: string | null, options?: {
    tail?: number; signal?: AbortSignal; onBeforePrepend?: () => void;
  }) => {
    if (before && contextBranchRef.current.pending) return;
    const branch = before ? contextBranchRef.current : { pending: true };
    if (!before) contextBranchRef.current = branch;
    try {
      const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1" });
      if (leafId) params.set("leafId", leafId);
      // Page upward: ask the server for the `tail` ancestors preceding `before`,
      // then prepend them. Omitting `before` fetches the most-recent `tail`.
      if (before) params.set("before", before);
      if (options?.tail) params.set("tail", String(options.tail));
      const url = `/api/sessions/${encodeURIComponent(sid)}/context?${params}`;
      const res = await fetch(url, { signal: options?.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as { context: SessionData["context"] };
      if (sessionIdRef.current !== sid || options?.signal?.aborted || !sessionHookMountedRef.current
        || branch !== contextBranchRef.current) return;
      let context = d.context;
      if (before) {
        const loaded = loadedContextRef.current;
        if (loaded?.sessionId !== sid || loaded.context.oldestEntryId !== before) return;
        options?.onBeforePrepend?.();
        context = {
          ...loaded.context,
          messages: [...d.context.messages, ...loaded.context.messages],
          entryIds: [...d.context.entryIds, ...loaded.context.entryIds],
          oldestEntryId: d.context.oldestEntryId,
          hasMore: d.context.hasMore,
        };
        setMessages((prev) => [...d.context.messages, ...prev]);
      } else {
        setMessages(context.messages);
      }
      loadedContextRef.current = { sessionId: sid, context };
      setData((prev) => prev?.sessionId === sid ? { ...prev, context } : prev);
      setEntryIds(context.entryIds);
      setHistoryCursor(context.oldestEntryId);
      setHasEarlierMessages(context.hasMore);
      return d.context;
    } catch (e) {
      if (!options?.signal?.aborted) console.error("Failed to load context:", e);
    } finally {
      if (!before) branch.pending = false;
    }
  }, []);

  const loadTools = useCallback(async (sid: string) => {
    try {
      const tools = await sendAgentCommand<ToolEntry[]>(sid, { type: "get_tools" });
      if (!tools || !sessionHookMountedRef.current || sessionIdRef.current !== sid) return null;
      setAvailableTools(tools);
      const { getPresetFromTools } = await import("@/lib/tool-presets");
      setToolPresetState(getPresetFromTools(tools));
      onSystemToolsChange?.(tools);
      return tools;
    } catch (e) {
      console.error("Failed to load tools:", e);
      return null;
    }
  }, [onSystemToolsChange, setToolPresetState]);

  const promoteNewSession = useCallback((messageCount = 0, firstMessage = "(no messages)") => {
    const sid = sessionIdRef.current;
    const cwd = createdCwdRef.current ?? newSessionCwd;
    if (!isNew || !cwd || !sid || newSessionPromotedRef.current) return;
    newSessionPromotedRef.current = true;
    const provisionalDraftKey = newSessionDraftKey;
    if (!provisionalDraftKey) return;
    if (provisionalDraftKey !== sid) {
      draftKeyAliasesRef.current.set(provisionalDraftKey, sid);
      const input = opts.chatInputRef?.current;
      if (input) input.rekeyDraft(provisionalDraftKey, sid);
      else rekeyDraft(provisionalDraftKey, sid);
    }
    onSessionCreated?.({
      id: sid,
      path: "",
      cwd,
      ...(projectId !== undefined ? { projectId } : {}),
      name: undefined,
      created: new Date().toISOString(),
      modified: new Date().toISOString(),
      messageCount,
      firstMessage,
      transient: true,
    }, provisionalDraftKey);
  }, [isNew, newSessionCwd, projectId, newSessionDraftKey, onSessionCreated, opts.chatInputRef]);

  const ensureNewSession = useCallback(async () => {
    if (sessionIdRef.current) return sessionIdRef.current;
    if (!isNew) return sessionIdRef.current;
    if (ensuringNewSessionRef.current) return ensuringNewSessionRef.current;

    const promise = (async () => {
      // Only send explicit user overrides. The server resolves the current
      // enabledModels scope atomically with AgentSession construction.
      const selectedModel = newSessionModelOverrideRef.current;
      const selectedThinkingLevel = thinkingLevelOverrideRef.current;
      if (selectedModel) setPendingModel(selectedModel);
      const toolNames = getToolNamesForPreset(toolPreset);
      const res = await fetch("/api/agent/new", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd: newSessionCwd,
          projectId,
          type: "ensure_session",
          toolNames,
          ...(selectedModel ? { provider: selectedModel.provider, modelId: selectedModel.modelId } : {}),
          ...(selectedThinkingLevel
            ? { thinkingLevel: selectedThinkingLevel }
            : {}),
        }),
      });
      const result = await res.json() as {
        sessionId: string;
        cwd?: string;
        error?: string;
        model?: SelectedModel | null;
        thinkingLevel?: ThinkingLevelOption;
      };
      if (!res.ok) throw new Error(result.error ?? `HTTP ${res.status}`);
      const realId = result.sessionId;
      createdCwdRef.current = result.cwd ?? newSessionCwd;
      sessionIdRef.current = realId;
      if (result.model && newSessionModelOverrideRef.current === selectedModel) {
        setPendingModel(result.model);
        if (!selectedModel) setNewSessionDefaultModel(result.model);
      }
      if (
        result.thinkingLevel
        && thinkingLevelOverrideRef.current === selectedThinkingLevel
      ) {
        if (selectedThinkingLevel) thinkingLevelOverrideRef.current = result.thinkingLevel;
        setThinkingLevel(result.thinkingLevel);
      }
      return realId;
    })();

    ensuringNewSessionRef.current = promise;
    try {
      return await promise;
    } finally {
      ensuringNewSessionRef.current = null;
    }
  }, [isNew, newSessionCwd, projectId, toolPreset]);

  // Opening the System or Tools panel may initialize an otherwise dormant
  // session. This is deliberately a non-prompt command: it creates no message
  // or model run, but lets users inspect the exact prompt before sending one.
  const loadSystemInfo = useCallback(async () => {
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (!sid) return;

    const [state] = await Promise.all([
      sendAgentCommand<AgentStateResponse>(sid, { type: "get_state" }),
      loadTools(sid),
    ]);
    if (!sessionHookMountedRef.current || sessionIdRef.current !== sid) return;
    syncLiveModel(state);
    setSystemPrompt(state.systemPrompt ?? "");
  }, [ensureNewSession, loadTools, syncLiveModel]);

  const loadSlashCommands = useCallback(async () => {
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (!sid) {
      setSlashCommands([]);
      return [] as SlashCommandInfo[];
    }
    setSlashCommandsLoading(true);
    try {
      const [data] = await Promise.all([
        sendAgentCommand<SlashCommandsResponse>(sid, { type: "get_commands" }),
        loadTools(sid),
      ]);
      const commands = data?.commands ?? [];
      setSlashCommands(commands);
      return commands;
    } catch (e) {
      console.error("Failed to load slash commands:", e);
      setSlashCommands([]);
      return [] as SlashCommandInfo[];
    } finally {
      setSlashCommandsLoading(false);
    }
  }, [ensureNewSession, loadTools]);

  const cancelEventStreamGrace = useCallback(() => {
    eventStreamGraceGenerationRef.current += 1;
    eventStreamGraceActiveRef.current = false;
    if (eventStreamGraceTimerRef.current) {
      clearTimeout(eventStreamGraceTimerRef.current);
      eventStreamGraceTimerRef.current = null;
    }
  }, []);

  const closeEvents = useCallback(() => {
    eventConnectionRef.current?.close();
  }, []);

  const ensureEventsConnected = useCallback((sid: string) => (
    eventConnectionRef.current!.ensureConnected(sid)
  ), []);

  const maintainEventsConnected = useCallback((sid: string) => {
    eventConnectionRef.current!.maintain(sid);
  }, []);

  const observeSession = !previewOnly || opts.sessionRunning === true;

  useEffect(() => {
    const sid = session?.id;
    if (!sid || previewOnly) return;
    let disposed = false;
    let renewing = false;

    const renewLease = async () => {
      if (disposed || renewing) return;
      renewing = true;
      try {
        const response = await fetch(`/api/agent/${encodeURIComponent(sid)}/lease`, {
          method: "POST",
          cache: "no-store",
        });
        if (!response.ok || disposed) return;
        const result = await response.json() as { renewed?: number };
        if (
          !disposed
          && result.renewed === 0
          && sessionIdRef.current === sid
          && sessionPropIdRef.current === sid
        ) {
          closeEvents();
          maintainEventsConnected(sid);
        }
      } catch {
        // Retry on the next interval; the SSE connection remains the primary path.
      } finally {
        renewing = false;
      }
    };

    const interval = setInterval(() => void renewLease(), SESSION_LEASE_RENEW_INTERVAL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void renewLease();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      disposed = true;
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [closeEvents, maintainEventsConnected, previewOnly, session?.id]);

  const respondToExtensionUi = useCallback(async (
    request: ExtensionUiDialogRequest,
    response: ExtensionUiAnswer,
  ) => {
    const sid = sessionIdRef.current;
    if (!sid || pendingExtensionAnswers.current.has(request.id)) return false;
    pendingExtensionAnswers.current.add(request.id);
    try {
      // Advance the queue only when the server closes this request. A failed
      // submission leaves the same question and the user's input in place.
      await sendAgentCommand(sid, {
        type: "extension_ui_response",
        id: request.id,
        ...response,
      });
      if (request.method === "question") dispatchExtensionUi({ type: "closed", id: request.id });
      return true;
    } catch (e) {
      console.error("Failed to send extension UI response:", e);
      return false;
    } finally {
      pendingExtensionAnswers.current.delete(request.id);
    }
  }, []);

  const sendExtensionCustomInput = useCallback(async (request: ExtensionUiCustomRequest, data: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, {
        type: "extension_ui_input",
        id: request.id,
        data,
      });
    } catch (e) {
      console.error("Failed to send extension custom UI input:", e);
    }
  }, []);

  const answerExtensionCustomUi = useCallback(async (requestId: string, value: unknown) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, {
        type: "extension_ui_response",
        id: requestId,
        ...(value === undefined ? { cancelled: true } : { customValue: value }),
      });
    } catch (e) {
      console.error("Failed to answer extension custom UI:", e);
    }
  }, []);

  const sendExtensionCardMessage = useCallback(async (requestId: string, message: unknown) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, {
        type: "extension_ui_card_message",
        id: requestId,
        message,
      });
    } catch (e) {
      console.error("Failed to send extension web card message:", e);
    }
  }, []);

  const fallbackExtensionCard = useCallback(async (requestId: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, {
        type: "extension_ui_card_fallback",
        id: requestId,
      });
    } catch (e) {
      console.error("Failed to fall back from extension web card:", e);
    }
  }, []);

  const addNotice = useCallback((notice: { id?: string; message: string; type?: NoticeType }) => {
    const message = notice.message.trim();
    if (!message) return;
    dispatchNotice({
      type: "add",
      notice: {
        id: notice.id ?? createNoticeId(),
        message,
        type: notice.type ?? "info",
      },
    });
  }, []);

  const handleExtensionUiRequest = useCallback((request: ExtensionUiRequest) => {
    if (request.method === "custom" && request.closed) {
      dispatchExtensionUi({ type: "closed", id: request.id });
      return;
    }
    if (isBlockingExtensionUiRequest(request)) {
      dispatchExtensionUi({ type: "request", request });
      onAttentionNeeded?.(request);
      return;
    }

    switch (request.method) {
      case "notify": {
        addNotice({
          id: request.id,
          message: request.message,
          type: request.notifyType ?? "info",
        });
        break;
      }
      case "setStatus":
        setExtensionStatuses((prev) => {
          const rest = prev.filter((item) => item.key !== request.statusKey);
          return request.statusText !== undefined
            ? [...rest, { key: request.statusKey, text: request.statusText }]
            : rest;
        });
        break;
      case "setWidget":
        setExtensionWidgets((prev) => {
          const rest = prev.filter((item) => item.key !== request.widgetKey);
          return request.widgetLines
            ? [...rest, {
                key: request.widgetKey,
                lines: request.widgetLines,
                placement: request.widgetPlacement ?? "aboveEditor",
              }]
            : rest;
        });
        break;
      case "setTitle":
        if (request.title) document.title = request.title;
        break;
      case "set_editor_text":
        opts.chatInputRef?.current?.insertText(request.text);
        break;
    }
  }, [addNotice, onAttentionNeeded, opts.chatInputRef]);

  const settleUiStage = useCallback((markSettled = true) => {
    const wasRunning = agentRunningRef.current;
    agentRunningRef.current = false;
    setAgentRunning(false);
    setActiveComputerUseApprovalPolicy(null);
    setAgentPhase(null);
    setRetryInfo(null);
    setActiveToolResults(new Map());
    const current = runClockRef.current;
    if (markSettled && current?.authoritative) settledRunStartedAtRef.current = current.startedAt;
    publishRunClock(null);
    dispatch({ type: "end" });
    return wasRunning;
  }, [publishRunClock]);

  const wasObservingPreview = useRef(false);
  useEffect(() => {
    if (!previewOnly || !session?.id) return;
    if (wasObservingPreview.current && !observeSession) {
      sdkAgentActiveRef.current = false;
      rpcPromptPendingRef.current = false;
      settleUiStage(false);
      void loadSession(session.id);
    }
    wasObservingPreview.current = observeSession;
  }, [loadSession, observeSession, previewOnly, session?.id, settleUiStage]);

  const notifyPromptStage = useCallback((runId: number) => {
    if (notifiedPromptRunIdRef.current === runId) return false;
    notifiedPromptRunIdRef.current = runId;
    onAgentEnd?.();
    return true;
  }, [onAgentEnd]);

  const scheduleEventStreamClose = useCallback((sid: string) => {
    if (sessionPropIdRef.current === sid) {
      cancelEventStreamGrace();
      return;
    }
    cancelEventStreamGrace();
    eventStreamGraceActiveRef.current = true;
    const generation = eventStreamGraceGenerationRef.current;

    const checkServerIdle = async () => {
      if (
        generation !== eventStreamGraceGenerationRef.current
        || sessionIdRef.current !== sid
        || !eventStreamGraceActiveRef.current
      ) return;

      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
        if (
          generation !== eventStreamGraceGenerationRef.current
          || sessionIdRef.current !== sid
          || !eventStreamGraceActiveRef.current
        ) return;

        const state = data.state;
        syncLiveModel(state);
        const promptActive = Boolean(data.running && state && (state.isStreaming || state.isPromptRunning));
        if (promptActive && syncRunActivity(state?.runActivity, state?.isStreaming ? "waiting_model" : "running_command")) {
          eventStreamGraceActiveRef.current = false;
          eventStreamGraceTimerRef.current = null;
          sdkAgentActiveRef.current = Boolean(state?.isStreaming);
          rpcPromptPendingRef.current = Boolean(state?.isPromptRunning);
          agentRunningRef.current = true;
          setAgentRunning(true);
          return;
        }

        if (data.running && state?.isCompacting) {
          setIsCompacting(true);
          eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), PROMPT_SETTLE_POLL_MS);
          return;
        }

        eventStreamGraceActiveRef.current = false;
        eventStreamGraceTimerRef.current = null;
        closeEvents();
      } catch {
        // Keep the stream alive while state cannot be verified.
        if (
          generation !== eventStreamGraceGenerationRef.current
          || sessionIdRef.current !== sid
          || !eventStreamGraceActiveRef.current
        ) return;
        eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), PROMPT_SETTLE_POLL_MS);
      }
    };

    eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), EVENT_STREAM_IDLE_GRACE_MS);
  }, [cancelEventStreamGrace, closeEvents, syncLiveModel, syncRunActivity]);

  const finishPromptWithoutStream = useCallback(async (sid: string | null = sessionIdRef.current, runId = promptRunIdRef.current) => {
    // Bail out before loadSession too: a stale finish for a previous run
    // must not overwrite the messages of the run currently streaming.
    if (!sessionHookMountedRef.current || promptRunIdRef.current !== runId || sessionIdRef.current !== sid) return;
    try {
      if (sid) await Promise.all([loadSession(sid), loadGoal(undefined, sid)]);
    } finally {
      if (!sessionHookMountedRef.current || promptRunIdRef.current !== runId || sessionIdRef.current !== sid) return;
      const promptWasPending = rpcPromptPendingRef.current;
      const agentWasActive = sdkAgentActiveRef.current;
      rpcPromptPendingRef.current = false;
      sdkAgentActiveRef.current = false;
      optimisticUserMessageRef.current = null;
      const wasRunning = settleUiStage();
      if (promptWasPending) {
        notifyPromptStage(runId);
      } else if (agentWasActive && wasRunning) {
        onAgentEnd?.();
      }
      if (sid) scheduleEventStreamClose(sid);
    }
  }, [loadGoal, loadSession, notifyPromptStage, onAgentEnd, scheduleEventStreamClose, settleUiStage]);

  const waitForPromptSettlement = useCallback(async (sid: string, runId?: number) => {
    await delay(PROMPT_SETTLE_INITIAL_DELAY_MS);
    const startedAt = Date.now();

    while (agentRunningRef.current && Date.now() - startedAt < PROMPT_SETTLE_MAX_MS) {
      if (runId !== undefined && promptRunIdRef.current !== runId) return;
      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}?slim=1`);
        if (res.ok) {
          const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
          if (!sessionHookMountedRef.current || sessionIdRef.current !== sid
            || (runId !== undefined && promptRunIdRef.current !== runId)) return;
          const state = data.state;
          syncLiveModel(state);
          if (!data.running || !state || (!state.isStreaming && !state.isPromptRunning)) {
            await finishPromptWithoutStream(sid, runId);
            return;
          }
          if (state.runActivity) syncRunActivity(state.runActivity);
        }
      } catch {
        // SSE remains the primary completion path.
      }
      await delay(PROMPT_SETTLE_POLL_MS);
    }
  }, [finishPromptWithoutStream, syncLiveModel, syncRunActivity]);

  const waitForBashSettlement = useCallback(async (sid: string) => {
    const recoveryId = bashRecoveryIdRef.current + 1;
    bashRecoveryIdRef.current = recoveryId;

    while (
      bashRunningRef.current
      && bashRecoveryIdRef.current === recoveryId
      && sessionIdRef.current === sid
    ) {
      await delay(BASH_STATE_RECONCILE_MS);
      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}?slim=1`);
        if (!res.ok) continue;
        const data = await res.json() as { state?: AgentStateResponse };
        syncLiveModel(data.state);
        if (data.state?.isBashRunning) continue;

        await loadSession(sid);
        if (bashRecoveryIdRef.current !== recoveryId || sessionIdRef.current !== sid) return;
        bashRunningRef.current = false;
        setBashRunning(false);
        setPendingBash(null);
        return;
      } catch {
        // Keep polling while the page is mounted; network recovery is transparent.
      }
    }
  }, [loadSession, syncLiveModel]);

  const refreshLiveContextUsage = useCallback(async (sid: string, signal?: AbortSignal) => {
    const runId = promptRunIdRef.current;
    const response = await fetch(`/api/agent/${encodeURIComponent(sid)}?slim=1`, { signal });
    if (!response.ok) return;
    const { state } = await response.json() as { state?: AgentStateResponse };
    if (sessionHookMountedRef.current && sessionIdRef.current === sid && promptRunIdRef.current === runId
      && state?.contextUsage !== undefined) setContextUsage(state.contextUsage);
  }, []);

  // Reconcile client streaming state with the server. When SSE events are
  // missed (network drop, mobile tab backgrounded, half-open connection),
  // agent_end never arrives and the UI stays in streaming state forever.
  // If the server reports idle while we still think it's running, finish
  // through the same settlement path used by non-streaming prompts.
  const reconcileAgentState = useCallback(async (sid: string) => {
    if (!agentRunningRef.current || sessionIdRef.current !== sid) return;
    const runId = promptRunIdRef.current;
    try {
      const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
      if (!res.ok) return;
      const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
      // A slow response can straddle a run boundary (previous run finished
      // and the user already started the next one while this request was in
      // flight) — everything in it is stale, drop it.
      if (!sessionHookMountedRef.current || sessionIdRef.current !== sid || promptRunIdRef.current !== runId) return;
      const state = data.state;
      syncLiveModel(state);
      syncLiveWorkMode(sid, state);
      // Mirror compaction state unconditionally: a missed compaction_end
      // would otherwise leave the "Stop compaction" UI stuck. No state
      // (wrapper destroyed) means nothing is compacting.
      setIsCompacting(state?.isCompacting ?? false);
      setQueuedMessages(normalizeQueuedMessages(state?.queuedMessages));
      const busy = data.running && state
        && (state.isStreaming || state.isPromptRunning || state.isCompacting);
      if (busy) {
        if (state.runActivity && !syncRunActivity(state.runActivity)) return;
        setActiveComputerUseApprovalPolicy(state.computerUseApprovalPolicy ?? null);
        sdkAgentActiveRef.current = Boolean(state.isStreaming);
        rpcPromptPendingRef.current = Boolean(state.isPromptRunning);
        return;
      }
      if (!agentRunningRef.current) return;
      if (state) {
        if (state.contextUsage !== undefined) setContextUsage(state.contextUsage ?? null);
        if (state.systemPrompt !== undefined) setSystemPrompt(state.systemPrompt ?? null);
        if (state.extensionStatuses !== undefined) setExtensionStatuses(state.extensionStatuses ?? []);
        if (state.extensionWidgets !== undefined) setExtensionWidgets(state.extensionWidgets ?? []);
      }
      await finishPromptWithoutStream(sid, runId);
    } catch {
      // Network still down — the next poll / visibility / online tick retries.
    }
  }, [finishPromptWithoutStream, syncLiveModel, syncLiveWorkMode, syncRunActivity]);

  // Recovery net for missed SSE events: while the agent is running, verify
  // against the server periodically and whenever the tab returns to the
  // foreground or the network comes back.
  useEffect(() => {
    if (!agentRunning) return;
    const reconcile = () => {
      // Read the ref on every tick: for brand-new sessions the id is
      // assigned only after ensure_session returns.
      const sid = sessionIdRef.current;
      if (sid) void reconcileAgentState(sid);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") reconcile();
    };
    const interval = setInterval(reconcile, AGENT_STATE_RECONCILE_MS);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", reconcile);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", reconcile);
    };
  }, [agentRunning, reconcileAgentState]);

  useEffect(() => {
    agentRunningRef.current = agentRunning;
  }, [agentRunning]);

  const handleAgentEvent = useCallback((event: AgentEvent) => {
    if (!sessionHookMountedRef.current) return;
    touchRunActivity(event.activityAt);
    switch (event.type) {
      case "work_mode_changed": {
        const sid = sessionIdRef.current;
        const { workMode, pendingWorkMode, workModeRevision } = event;
        if (!sid || !isWorkMode(workMode) || (pendingWorkMode !== null && !isWorkMode(pendingWorkMode))
          || typeof workModeRevision !== "number" || !Number.isSafeInteger(workModeRevision)) break;
        const previous = workModeRef.current?.sid === sid ? workModeRef.current.state : undefined;
        updateWorkMode(sid, { workMode, pendingWorkMode, workModeRevision });
        if (previous?.workMode !== workMode && (previous?.workModeRevision ?? -1) < workModeRevision) {
          setSlashCommands([]);
          void loadTools(sid);
        }
        break;
      }
      case "connected": {
        if (Array.isArray(event.extensionUiRequestIds)) {
          dispatchExtensionUi({ type: "snapshot", ids: event.extensionUiRequestIds.filter((id): id is string => typeof id === "string") });
        }
        dispatch({ type: "end" });
        const activity = event.runActivity as RunActivity | undefined;
        if ((event.isStreaming === true || activity) && syncRunActivity(activity)) {
          setActiveComputerUseApprovalPolicy(event.computerUseApprovalPolicy === "full" ? "full" : "ask");
          cancelEventStreamGrace();
          sdkAgentActiveRef.current = true;
          agentRunningRef.current = true;
          setAgentRunning(true);
        }
        break;
      }
      case "agent_start": {
        if (!syncRunActivity(event.runActivity as RunActivity | undefined)) break;
        const sid = sessionIdRef.current;
        if (sid && event.resumedGoal) updateGoalState(sid, event.resumedGoal as SessionGoal);
        setActiveComputerUseApprovalPolicy(event.computerUseApprovalPolicy === "full" ? "full" : "ask");
        cancelEventStreamGrace();
        sdkAgentActiveRef.current = true;
        agentRunningRef.current = true;
        setAgentRunning(true);
        dispatch({ type: "start" });
        break;
      }
      case "agent_end":
        // One logical prompt can emit multiple agent_end events before retrying,
        // compacting, or continuing messages queued by extension handlers.
        // Keep the stream open until prompt_done/agent_settled and the idle grace.
        if (!agentRunningRef.current) break;
        setAgentPhase(null);
        setRetryInfo(null);
        dispatch({ type: "end" });
        if (sessionIdRef.current) {
          loadSession(sessionIdRef.current);
          fetch(`/api/agent/${encodeURIComponent(sessionIdRef.current)}`)
            .then((r) => r.json())
            .then((d: { state?: AgentStateResponse }) => {
              syncLiveModel(d.state);
              if (agentRunningRef.current && d.state?.contextUsage !== undefined) setContextUsage(d.state.contextUsage);
              if (d.state?.systemPrompt !== undefined) setSystemPrompt(d.state.systemPrompt ?? null);
              if (d.state?.extensionStatuses !== undefined) setExtensionStatuses(d.state.extensionStatuses ?? []);
              if (d.state?.extensionWidgets !== undefined) setExtensionWidgets(d.state.extensionWidgets ?? []);
              // Aborted turns can leave messages queued in pi (delivered with the
              // next turn); dead wrapper (no state) means the queue is gone.
              setQueuedMessages(normalizeQueuedMessages(d.state?.queuedMessages));
            })
            .catch(() => {});
        }
        break;
      case "agent_settled": {
        const agentWasActive = sdkAgentActiveRef.current;
        sdkAgentActiveRef.current = false;
        if (!agentWasActive || rpcPromptPendingRef.current) break;

        const sid = sessionIdRef.current;
        const wasRunning = settleUiStage();
        setIsCompacting(false);
        if (sid) {
          void loadSession(sid);
          void loadGoal(undefined, sid);
          void refreshLiveContextUsage(sid).catch(() => {});
          scheduleEventStreamClose(sid);
        }
        if (wasRunning) onAgentEnd?.();
        break;
      }
      case "prompt_done":
        {
          const runId = promptRunIdRef.current;
          const promptWasPending = rpcPromptPendingRef.current;
          rpcPromptPendingRef.current = false;
          optimisticUserMessageRef.current = null;
          const firstNotification = notifyPromptStage(runId);
          if (!promptWasPending && !firstNotification) break;

          const sid = sessionIdRef.current;
          if (sid) {
            void loadSession(sid);
            void loadGoal(undefined, sid);
          }
          // An extension-injected agent may already have started before the
          // command's prompt_done. Keep that active stage visible and let its
          // agent_settled event perform the next completion transition.
          if (!sdkAgentActiveRef.current) {
            settleUiStage();
            if (sid) {
              void refreshLiveContextUsage(sid).catch(() => {});
              scheduleEventStreamClose(sid);
            }
          }
        }
        break;
      case "prompt_error":
        addNotice({ type: "error", message: (event.errorMessage as string | undefined) ?? "Command failed" });
        break;
      case "extension_error":
        addNotice({
          type: "error",
          message: (event.error as string | undefined) ?? "Extension command failed",
        });
        break;
      case "message_start":
      case "message_update": {
        // Ignore streaming events arriving after this run already finished
        // (e.g. SSE data buffered while the tab was frozen, flushed after
        // reconcile) — they would resurrect a ghost streaming bubble.
        if (!agentRunningRef.current) break;
        if (event.type === "message_start") {
          const msg = event.message as AgentMessage | undefined;
          if (msg?.role === "user") break;
          if (msg?.role === "assistant") {
            dispatch({ type: "snapshot", message: msg });
            if (msg.content.length > 0) setAgentPhase(clearModelActivityPhase);
          } else if (msg) {
            setAgentPhase(clearModelActivityPhase);
          }
        } else {
          const delta = event.assistantMessageEvent as ClientAssistantMessageEvent | undefined;
          if (delta) {
            dispatch({ type: "delta", event: delta });
            if (delta.type !== "toolcall_start" && delta.type !== "toolcall_delta") {
              setAgentPhase(clearModelActivityPhase);
            }
          }
        }
        // Live-follow the streaming output only when the user is already near
        // the bottom of the message list. If they scrolled up, leave them there.
        if (!pendingScrollToUserRef.current && isNearBottomRef.current && liveFollowFrameRef.current === null) {
          // Defer the scroll so React has time to update the DOM with the new
          // streaming content; otherwise scrollIntoView may target stale layout.
          liveFollowFrameRef.current = requestAnimationFrame(() => {
            liveFollowFrameRef.current = null;
            if (isNearBottomRef.current) scrollToBottom("auto");
          });
        }
        break;
      }
      case "message_end": {
        // Same late-event guard: after reconcile finished this run,
        // loadSession already loaded this message from the session file —
        // appending it again would duplicate it.
        if (!agentRunningRef.current) break;
        const completed = event.message as AgentMessage | undefined;
        if (completed && completed.role === "user") {
          // Pi can emit a system/loadout update before acknowledging the user
          // prompt. Match the local placeholder even when it isn't last.
          const turnWorkMode = event.turnWorkMode === "plan" || event.turnWorkMode === "goal" ? event.turnWorkMode : undefined;
          const isSteering = event.isSteering === true ? true : undefined;
          const delivered: UserMessage = { ...completed, turnWorkMode, isSteering };
          const optimistic = optimisticUserMessageRef.current;
          optimisticUserMessageRef.current = null;
          setMessages((prev) => reconcileDeliveredUserMessage(prev, optimistic, delivered));
        } else if (completed) {
          setMessages((prev) => [...prev, normalizeToolCalls(completed)]);
        }
        dispatch({ type: "end" });
        setAgentPhase((previous) => previous?.kind === "running_tools" ? previous : { kind: "waiting_model" });
        break;
      }
      case "subagent_status": {
        touchRunActivity(event.activityAt);
        const details = event.subagent as SubagentToolDetails | undefined;
        if (typeof event.toolCallId === "string" && details?.kind === "pi-web-subagent") {
          const id = event.toolCallId;
          setLiveSubagents((previous) => new Map(previous).set(id, details));
        }
        break;
      }
      case "subagent_wait_changed":
        if (agentRunningRef.current) syncRunActivity(event.runActivity as RunActivity | undefined);
        break;
      case "subagent_required_unmet":
        addNotice({ type: "warning", message: t("chat.subagentRequiredUnmet") });
        break;
      case "tool_execution_start": {
        if (!agentRunningRef.current) break;
        const id = event.toolCallId as string;
        const name = event.toolName as string;
        setAgentPhase((prev) => {
          const tools = prev?.kind === "running_tools" ? [...prev.tools] : [];
          if (!tools.some((t) => t.id === id)) tools.push({ id, name });
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "tool_execution_update": {
        if (!agentRunningRef.current) break;
        const id = event.toolCallId as string;
        const name = event.toolName as string;
        const partialResult = event.partialResult as Partial<ToolResultMessage> | undefined;
        const content = partialResult?.content;
        if ((name === "bash" || name === "powershell") && Array.isArray(content)) {
          setActiveToolResults((prev) => {
            const next = new Map(prev);
            next.set(id, {
              role: "toolResult",
              toolCallId: id,
              toolName: name,
              content,
              isError: partialResult?.isError,
              details: partialResult?.details,
            });
            return next;
          });
        }
        const progress = getToolExecutionProgress(event.partialResult);
        setAgentPhase((prev) => {
          const tools = prev?.kind === "running_tools" ? [...prev.tools] : [];
          const existing = tools.find((tool) => tool.id === id);
          const updated = {
            id,
            name: name || existing?.name || "tool",
            progress: progress ?? existing?.progress,
          };
          return {
            kind: "running_tools",
            tools: [...tools.filter((tool) => tool.id !== id), updated],
          };
        });
        break;
      }
      case "tool_execution_end": {
        if (!agentRunningRef.current) break;
        const id = event.toolCallId as string;
        setActiveToolResults((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Map(prev);
          next.delete(id);
          return next;
        });
        setAgentPhase((prev) => {
          if (prev?.kind !== "running_tools") return prev;
          const tools = prev.tools.filter((t) => t.id !== id);
          if (tools.length === 0) return { kind: "waiting_model" };
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "queue_update":
        setQueuedMessages(normalizeQueuedMessages(event as Partial<QueuedMessages>));
        break;
      case "auto_retry_start":
        setRetryInfo({ attempt: event.attempt as number, maxAttempts: event.maxAttempts as number, errorMessage: event.errorMessage as string | undefined });
        break;
      case "auto_retry_end":
        setRetryInfo(null);
        break;
      case "auto_compaction_start":
      case "compaction_start":
        setIsCompacting(true);
        setCompactError(null);
        setCompactResult(null);
        break;
      case "auto_compaction_end":
      case "compaction_end":
        setIsCompacting(false);
        if (event.errorMessage) {
          setCompactError(event.errorMessage as string);
          setCompactResult(null);
        } else if (!event.aborted) {
          setCompactResult(readCompactResult(event.result, (event.reason as string | undefined) ?? "auto"));
          if (sessionIdRef.current) loadSession(sessionIdRef.current);
        }
        break;
      case "extension_ui_request":
        handleExtensionUiRequest(event as ExtensionUiRequest);
        break;
      case "extension_ui_closed":
        if (typeof event.id === "string") dispatchExtensionUi({ type: "closed", id: event.id });
        break;
    }
  }, [addNotice, cancelEventStreamGrace, handleExtensionUiRequest, loadGoal, loadSession, loadTools, notifyPromptStage, onAgentEnd, refreshLiveContextUsage, scheduleEventStreamClose, scrollToBottom, settleUiStage, syncLiveModel, syncRunActivity, t, touchRunActivity, updateGoalState, updateWorkMode]);
  handleAgentEventRef.current = handleAgentEvent;

  const handleSend = useCallback(async (message: string, images?: AttachedImage[], restoreDraft = true, filePaths?: string[]) => {
    const trimmedMessage = message.trim();
    const hasAttachments = Boolean(images?.length || filePaths?.length);
    if (!trimmedMessage && !hasAttachments) return;
    if (agentRunningRef.current || bashRunningRef.current) {
      if (restoreDraft) restoreSubmission(message, images, composerDraftKey, filePaths);
      return;
    }
    const isSlashCommandPrompt = !hasAttachments && trimmedMessage.startsWith("/");

    const isBashCommand = !hasAttachments && trimmedMessage.startsWith("!");
    if (isBashCommand) {
      const isExcluded = trimmedMessage.startsWith("!!");
      const bashCmd = (isExcluded ? trimmedMessage.slice(2) : trimmedMessage.slice(1)).trim();
      if (!bashCmd) {
        restoreSubmission(message, images, composerDraftKey);
        return;
      }
      try {
        await pendingWorkModeChangeRef.current;
      } catch {
        restoreSubmission(message, images, composerDraftKey);
        return;
      }
      await executeBashRef.current?.(bashCmd, isExcluded);
      return;
    }

    const promptRunId = promptRunIdRef.current + 1;
    cancelEventStreamGrace();
    rpcPromptPendingRef.current = true;

    const promptMessage = appendFileAttachmentPaths(appendImageAttachmentPaths(message, images), filePaths);
    const imageBlocks = images?.map((img) => ({ type: "image" as const, source: { type: "base64" as const, media_type: img.mimeType, data: img.data } }));
    const modeState = workModeRef.current?.sid === sessionIdRef.current ? workModeRef.current?.state : undefined;
    const optimisticMode = modeState?.pendingWorkMode ?? modeState?.workMode ?? composerWorkMode;
    const userMsg: UserMessage = {
      role: "user",
      content: imageBlocks?.length
        ? [...(promptMessage.trim() ? [{ type: "text" as const, text: promptMessage }] : []), ...imageBlocks]
        : promptMessage,
      timestamp: Date.now(),
      turnWorkMode: optimisticMode === "plan" || optimisticMode === "goal" ? optimisticMode : undefined,
    };
    setMessages((prev) => [...prev, userMsg]);
    optimisticUserMessageRef.current = userMsg;
    promptRunIdRef.current = promptRunId;
    agentRunningRef.current = true;
    setAgentRunning(true);
    setActiveComputerUseApprovalPolicy(!isSlashCommandPrompt && optimisticMode !== "plan"
      && toolPreset !== "none" && toolPreset !== "read-only" ? computerUseApprovalPolicy ?? "ask" : "ask");
    syncRunActivity(undefined, isSlashCommandPrompt ? "running_command" : "waiting_model");
    dispatch({ type: "start" });
    pendingScrollToUserRef.current = true;
    setPromptAnchorActive(true);

    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    let sentSessionId: string | null = null;
    let promptRequestStarted = false;

    try {
      await beforePrompt?.();
      await pendingThinkingChangeRef.current;
      await pendingWorkModeChangeRef.current;
      await pendingGoalChangeRef.current;
      const persistedMode = workModeRef.current?.sid === sessionIdRef.current
        ? workModeRef.current?.state : undefined;
      const effectiveSubagentMode = subagentMode && (toolPreset === "none" || toolPreset === "read-only"
        || (persistedMode?.pendingWorkMode ?? persistedMode?.workMode ?? composerWorkMode) === "plan")
        ? "off" : subagentMode;
      const approval = !isSlashCommandPrompt && computerUseApprovalPolicy === "full"
        && (persistedMode?.pendingWorkMode ?? persistedMode?.workMode ?? composerWorkMode) !== "plan"
        && toolPreset !== "none" && toolPreset !== "read-only"
        ? { computerUseApprovalPolicy } : {};
      if (isNew) {
        const selectedModel = newSessionModel;
        const existingSid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
        const sid = existingSid ?? await ensureNewSession();

        if (!sid) throw new Error("Unable to create a session for the prompt");
        sentSessionId = sid;
        if (selectedModel) {
          setPendingModel(selectedModel);
          if (existingSid) {
            await sendAgentCommand(sid, { type: "set_model", provider: selectedModel.provider, modelId: selectedModel.modelId });
          }
        }
        await ensureEventsConnected(sid);
        promptRequestStarted = true;
        await sendAgentCommand(sid, {
          type: "prompt",
          message: promptMessage,
          ...approval,
          ...(effectiveSubagentMode ? { subagentMode: effectiveSubagentMode } : {}),
          ...(piImages?.length ? { images: piImages } : {}),
        });
        promoteNewSession(1, message);
      } else if (session) {
        sentSessionId = session.id;
        await ensureEventsConnected(session.id);
        promptRequestStarted = true;
        await sendAgentCommand(session.id, {
          type: "prompt",
          message: promptMessage,
          ...approval,
          ...(effectiveSubagentMode ? { subagentMode: effectiveSubagentMode } : {}),
          ...(piImages?.length ? { images: piImages } : {}),
        });
      } else {
        throw new Error("No active session for the prompt");
      }
      if (isSlashCommandPrompt && sentSessionId) {
        void waitForPromptSettlement(sentSessionId, promptRunId);
      }
    } catch (e) {
      console.error("Failed to send message:", e);
      const definitivelyRejected = !promptRequestStarted || isPromptRejectedError(e);
      // A transport/proxy failure after dispatch is ambiguous: the server may
      // have accepted the prompt before the response was lost. Keep SSE alive
      // until server state confirms the run is idle.
      if (!definitivelyRejected && sentSessionId) {
        void waitForPromptSettlement(sentSessionId, promptRunId);
        return;
      }
      rpcPromptPendingRef.current = false;
      if (!runClockRef.current?.authoritative) publishRunClock(null);
      setMessages((prev) => {
        const optimisticIndex = prev.lastIndexOf(userMsg);
        return optimisticIndex === -1
          ? prev
          : [...prev.slice(0, optimisticIndex), ...prev.slice(optimisticIndex + 1)];
      });
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      if (restoreDraft) restoreSubmission(message, images, composerDraftKey, filePaths);
      optimisticUserMessageRef.current = null;
      // Rejection only describes this submission. Another tab or an event we
      // missed may still have a real run active for the same session, so keep
      // its SSE connection until server state says the wrapper is idle.
      if (sentSessionId) {
        void reconcileAgentState(sentSessionId);
        return;
      }
      closeEvents();
      settleUiStage();
    }
  }, [isNew, newSessionModel, session, ensureNewSession, ensureEventsConnected, promoteNewSession, waitForPromptSettlement, addNotice, beforePrompt, cancelEventStreamGrace, closeEvents, composerDraftKey, composerWorkMode, computerUseApprovalPolicy, publishRunClock, reconcileAgentState, restoreSubmission, settleUiStage, subagentMode, syncRunActivity, toolPreset]);

  const executeBash = useCallback(async (command: string, excludeFromContext: boolean) => {
    if (agentRunningRef.current || bashRunningRef.current) return;
    const inputText = `${excludeFromContext ? "!!" : "!"}${command}`;
    bashRunningRef.current = true;
    setPendingBash({ command, excludeFromContext });
    setBashRunning(true);
    let sentSessionId: string | null = null;
    let requestStarted = false;
    let recovering = false;
    try {
      const sid = sessionIdRef.current ?? session?.id ?? await ensureNewSession();
      if (!sid) throw new Error("Unable to create a session for the shell command");
      sentSessionId = sid;
      await ensureEventsConnected(sid);
      requestStarted = true;
      await sendAgentCommand(sid, {
        type: "bash",
        command,
        excludeFromContext,
      });
      await loadSession(sid);
      promoteNewSession(1, inputText);
    } catch (e) {
      console.error("Failed to execute shell command:", e);
      // A transport/proxy failure after dispatch is ambiguous: the wrapper may
      // already be executing the command even though the response was lost.
      // Keep the command busy and reconcile with server state instead of
      // restoring a submission that the user could accidentally run twice.
      const definitivelyRejected = !requestStarted || e instanceof AgentCommandError;
      if (!definitivelyRejected && sentSessionId) {
        recovering = true;
        addNotice({
          type: "warning",
          message: "连接中断，正在确认命令状态。请勿重复执行；确认完成后会自动恢复。",
        });
        void waitForBashSettlement(sentSessionId);
        return;
      }
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      restoreSubmission(inputText, undefined, composerDraftKey);
    } finally {
      if (!recovering) {
        bashRunningRef.current = false;
        setPendingBash(null);
        setBashRunning(false);
      }
    }
  }, [addNotice, composerDraftKey, ensureEventsConnected, ensureNewSession, loadSession, promoteNewSession, restoreSubmission, session, waitForBashSettlement]);
  executeBashRef.current = executeBash;

  const handleAbort = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    if (bashRunningRef.current) {
      try {
        await sendAgentCommand(sid, { type: "abort_bash" });
      } catch (e) {
        console.error("Failed to abort bash:", e);
      }
      return;
    }
    try {
      await sendAgentCommand(sid, { type: "abort" });
    } catch (e) {
      console.error("Failed to abort:", e);
    }
  }, []);

  const handleFork = useCallback(async (entryId: string) => {
    if (forkPendingRef.current || agentRunningRef.current || bashRunningRef.current) return;
    const sid = sessionIdRef.current;
    if (!sid) return;
    forkPendingRef.current = true;
    setForkingEntryId(entryId);
    try {
      const result = await sendAgentCommand<{ cancelled?: boolean; newSessionId?: string }>(sid, {
        type: "fork_branch",
        entryId,
      });
      if (result?.cancelled || !result?.newSessionId) throw new Error(t("chat.quoteForkFailed"));
      if (sessionHookMountedRef.current && sessionIdRef.current === sid) onSessionForked?.(result.newSessionId);
    } catch {
      if (sessionHookMountedRef.current && sessionIdRef.current === sid) {
        addNotice({ type: "error", message: t("chat.quoteForkFailed") });
      }
    } finally {
      forkPendingRef.current = false;
      if (sessionHookMountedRef.current) setForkingEntryId(null);
    }
  }, [addNotice, onSessionForked, t]);

  const handleNavigate = useCallback(async (entryId: string): Promise<boolean> => {
    if (bashRunningRef.current) return false;
    const sid = sessionIdRef.current;
    if (!sid) return false;
    try {
      const result = await sendAgentCommand<{ cancelled?: boolean }>(sid, {
        type: "navigate_tree",
        targetId: entryId,
      });
      if (result?.cancelled || sessionIdRef.current !== sid) return false;
      await loadSession(sid);
      return sessionIdRef.current === sid;
    } catch (e) {
      console.error("Failed to navigate:", e);
      return false;
    }
  }, [loadSession]);

  const handleLeafChange = useCallback(async (leafId: string | null) => {
    if (bashRunningRef.current) return;
    setActiveLeafId(leafId);
    const sid = sessionIdRef.current;
    if (!sid) return;
    const context = await loadContext(sid, leafId);
    if (context && leafId) {
      sendAgentCommand(sid, { type: "navigate_tree", targetId: leafId }).catch(() => {});
    }
  }, [loadContext]);

  const notifyThinkingFallback = useCallback((level: ThinkingLevelOption, effective: ThinkingLevelOption) => {
    if (effective === level) return;
    const fallback = effective === "auto" ? t("chat.thinkingAuto") : effective;
    addNotice({ message: t("chat.thinkingFellBack", { level, fallback }) });
  }, [addNotice, t]);

  const handleModelChange = useCallback(async (provider: string, modelId: string) => {
    if (isNew) {
      const selectedModel = { provider, modelId };
      newSessionModelOverrideRef.current = selectedModel;
      setNewSessionModel(selectedModel);
      setPendingModel(selectedModel);
      const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
      if (!sid) {
        const level = thinkingLevelOverrideRef.current;
        const available = modelThinkingLevels[`${provider}:${modelId}`];
        if (level && available) {
          const effective = resolveThinkingLevelOption(level, available);
          thinkingLevelOverrideRef.current = effective;
          setThinkingLevel(effective);
          notifyThinkingFallback(level, effective);
        }
        return;
      }
      try {
        const result = await sendAgentCommand<{ thinkingLevel?: ThinkingLevelOption }>(sid, { type: "set_model", provider, modelId });
        if (result.thinkingLevel) {
          setThinkingLevel(result.thinkingLevel);
          const level = thinkingLevelOverrideRef.current;
          if (level) {
            thinkingLevelOverrideRef.current = result.thinkingLevel;
            notifyThinkingFallback(level, result.thinkingLevel);
          }
        }
      } catch (e) {
        console.error("Failed to set model:", e);
      }
      return;
    }
    const sid = sessionIdRef.current;
    if (!sid || modelSwitchPendingRef.current) return;
    const target = { provider, modelId };
    const previousOverride = currentModelOverride;
    modelSwitchPendingRef.current = true;
    setCurrentModelOverride(target);
    setModelSwitching(true);
    try {
      const selected = await sendAgentCommand<{ provider: string; id: string; thinkingLevel?: ThinkingLevelOption }>(sid, { type: "set_model", provider, modelId });
      setLiveModel({ provider: selected.provider, modelId: selected.id });
      const available = modelThinkingLevels[`${provider}:${modelId}`];
      if (selected.thinkingLevel && (selected.thinkingLevel === "auto"
        || (available && resolveThinkingLevelOption(thinkingLevel, available) !== thinkingLevel))) {
        notifyThinkingFallback(thinkingLevel, selected.thinkingLevel);
      }
      // Pi persists model_change synchronously. Reload the canonical session so
      // the model, thinking level, and active leaf all advance together.
      modelSwitchPendingRef.current = false;
      await loadSession(sid);
    } catch (e) {
      console.error("Failed to set model:", e);
      modelSwitchPendingRef.current = false;
      setCurrentModelOverride(previousOverride);
      addNotice({
        type: "error",
        message: `Failed to switch model: ${e instanceof Error ? e.message : String(e)}`,
      });
      // A failed response can still follow a server-side write (for example, a
      // dropped connection), so let the session file settle the displayed model.
      await loadSession(sid, false, true);
    } finally {
      modelSwitchPendingRef.current = false;
      setModelSwitching(false);
    }
  }, [addNotice, currentModelOverride, isNew, loadSession, modelThinkingLevels, notifyThinkingFallback, thinkingLevel]);

  const loadModels = useCallback(async (signal?: AbortSignal) => {
    const modelCwd = newSessionCwd ?? session?.cwd ?? "";
    const catalogUrl = modelCwd ? `/api/models?cwd=${encodeURIComponent(modelCwd)}` : "/api/models";
    const modelsUrl = standalone || savedCwdOutsideProject
      ? "/api/models?standalone=1"
      : withProjectQuery(catalogUrl, projectId ?? undefined);
    let d: ModelsResponse;
    try {
      const res = await fetch(modelsUrl, signal ? { signal } : undefined);
      if (!res.ok) {
        let detail = "";
        try {
          const body: unknown = await res.json();
          if (body && typeof body === "object" && "error" in body && typeof body.error === "string") {
            detail = body.error;
          }
        } catch (e) {
          if (e instanceof DOMException && e.name === "AbortError") throw e;
          // Non-JSON error responses fall back to the HTTP status.
        }
        throw new Error(detail || `Failed to load models (HTTP ${res.status})`);
      }
      d = await res.json() as ModelsResponse;
      signal?.throwIfAborted();
    } catch (e) {
      if (!signal?.aborted && !(e instanceof DOMException && e.name === "AbortError")) {
        setModelError(e instanceof Error ? e.message : String(e));
      }
      throw e;
    }
    setModelNames(d.models);
    setModelError(d.modelError ?? null);
    setModelScopeWarnings(d.modelScopeWarnings ?? []);
    setModelThinkingLevels(d.thinkingLevels ?? {});
    setModelThinkingLevelMaps(d.thinkingLevelMaps ?? {});
    const nextModelList = d.modelList ?? [];
    setModelList(nextModelList);
    const displayDefaultModel = d.defaultModel
      ? nextModelList.find((m) => m.id === d.defaultModel?.modelId && m.provider === d.defaultModel?.provider)
      : undefined;
    setNewSessionDefaultModel(displayDefaultModel
      ? { provider: displayDefaultModel.provider, modelId: displayDefaultModel.id }
      : null);
    if (isNew && !sessionIdRef.current) {
      // The first listed model is not necessarily the runtime's automatic choice.
      // An `enabledModels` pattern may pin a thinking level (`anthropic/*:high`).
      // Like pi, apply it to the model a new session starts with.
      const pinned = displayDefaultModel && d.thinkingLevelPins?.[`${displayDefaultModel.provider}/${displayDefaultModel.id}`];
      if (thinkingLevelOverrideRef.current === null) {
        setThinkingLevel((pinned as ThinkingLevelOption | undefined) ?? "auto");
      }
    }
  }, [isNew, newSessionCwd, projectId, savedCwdOutsideProject, session?.cwd, standalone]);

  const handleBuiltinSlashCommand = useCallback(async (text: string): Promise<BuiltinSlashCommandResult> => {
    if (!text.startsWith("/")) return { handled: false };
    const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
    if (!match) return { handled: false };

    const [, commandName, rawArgs = ""] = match;
    const args = rawArgs.trim();
    const sid = sessionIdRef.current ?? await ensureNewSession();
    const complete = (result: BuiltinSlashCommandResult): BuiltinSlashCommandResult => {
      if (!result.handled) return result;
      if (result.error) {
        addNotice({ type: "error", message: result.error });
      } else if (result.action !== "openSessionStats" && result.action !== "openMcpSettings") {
        addNotice({ type: "success", message: result.message ?? "Command completed" });
      }
      return result;
    };

    try {
      switch (commandName) {
        case "compact": {
          if (!sid || isCompacting) return complete({ handled: true, error: "No active session to compact" });
          setIsCompacting(true);
          setCompactError(null);
          setCompactResult(null);
          const result = await sendAgentCommand<CompactCommandResult>(sid, {
            type: "compact",
            ...(args ? { customInstructions: args } : {}),
          });
          setCompactResult(readCompactResult(result, "manual"));
          if (await loadSession(sid, true)) promoteNewSession();
          return complete({ handled: true, message: "Compacted context" });
        }

        case "reload": {
          if (!sid) return complete({ handled: true, error: "No active session to reload" });
          await sendAgentCommand(sid, { type: "reload" });
          await Promise.all([
            loadSession(sid, false, true),
            loadTools(sid),
            loadSlashCommands(),
            loadModels(),
          ]);
          return complete({ handled: true, message: t("i18n.sessionReloaded") });
        }

        case "name": {
          if (!sid) return complete({ handled: true, error: "No active session to name" });
          if (!args) return complete({ handled: true, error: "Usage: /name <name>" });
          await sendAgentCommand(sid, { type: "set_session_name", name: args });
          if (await loadSession(sid)) promoteNewSession();
          return complete({ handled: true, message: `Session renamed to ${args}` });
        }

        case "session": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          const stats = await sendAgentCommand<SessionStatsInfo>(sid, { type: "get_session_stats" });
          if (stats) {
            setSessionStatsOverride(stats);
          }
          onSessionStatsPanelOpen?.();
          return complete({ handled: true, action: "openSessionStats" });
        }

        case "mcp": {
          onOpenMcpSettings?.();
          return complete({ handled: true, action: "openMcpSettings" });
        }

        case "copy": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          const data = await sendAgentCommand<LastAssistantTextResponse>(sid, { type: "get_last_assistant_text" });
          const textToCopy = data?.text ?? "";
          if (!textToCopy) return complete({ handled: true, error: "No assistant message to copy" });
          await navigator.clipboard.writeText(textToCopy);
          return complete({ handled: true, message: "Copied last assistant message" });
        }

        case "clone": {
          if (!sid) return complete({ handled: true, error: "No active session to clone" });
          if (agentRunningRef.current || bashRunningRef.current) {
            return complete({ handled: true, error: "Cannot clone while the session is running" });
          }
          const result = await sendAgentCommand<{ cancelled?: boolean; newSessionId?: string }>(sid, {
            type: "clone",
            leafId: activeLeafId,
          });
          if (result?.cancelled || !result?.newSessionId) {
            return complete({ handled: true, error: "Cannot clone an empty or unsaved session" });
          }
          const completed = complete({ handled: true, message: "Cloned current session branch" });
          onSessionForked?.(result.newSessionId);
          return completed;
        }

        default:
          return { handled: false };
      }
    } catch (e) {
      return complete({ handled: true, error: e instanceof Error ? e.message : String(e) });
    } finally {
      if (commandName === "compact") setIsCompacting(false);
    }
  }, [activeLeafId, addNotice, ensureNewSession, isCompacting, loadModels, loadSession, loadSlashCommands, loadTools, promoteNewSession, onSessionForked, onSessionStatsPanelOpen, onOpenMcpSettings, t]);

  // Let AgentSession.prompt decide atomically whether to queue against the
  // current run or start a new turn if it settled while the request was in
  // flight. Direct steer/followUp calls can strand a message in an idle queue.
  const handleFollowUp = useCallback(async (
    message: string,
    images?: AttachedImage[],
    filePaths?: string[],
  ) => {
    const sid = sessionIdRef.current;
    const restore = () => restoreSubmission(message, images, composerDraftKey, filePaths);
    if (!sid) {
      restore();
      addNotice({ type: "error", message: "No active session for the queued message" });
      return;
    }
    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    try {
      await sendAgentCommand(sid, {
        type: "prompt",
        message: appendFileAttachmentPaths(appendImageAttachmentPaths(message, images), filePaths),
        streamingBehavior: "followUp",
        ...(piImages?.length ? {
          images: piImages,
          draftMessage: appendFileAttachmentPaths(message, filePaths),
          imagePaths: images?.map((image) => image.filePath ?? null),
        } : {}),
      });
    } catch (e) {
      console.error("Failed to submit streaming prompt:", e);
      // A transport failure after dispatch is ambiguous: the server may have
      // accepted the queued prompt before the response was lost. Restoring in
      // that case would invite a duplicate turn.
      if (isPromptRejectedError(e)) restore();
      addNotice({
        type: "error",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }, [addNotice, composerDraftKey, restoreSubmission]);

  const handleAbortCompaction = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "abort_compaction" });
    } catch (e) {
      console.error("Failed to abort compaction:", e);
    }
  }, []);

  const handleQueueAction = useCallback(async (id: string, action: QueueAction) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      const draft = await sendAgentCommand<ChatDraft | null>(sid, { type: "update_queue_item", id, action });
      if (sessionIdRef.current === sid) {
        setQueuedMessages((current) => ({
          ...current,
          items: current.items?.flatMap((item) => item.id !== id ? [item] : action === "steer"
            ? [{ ...item, kind: "steer" }]
            : []),
        }));
      }
      if (draft) restoreSubmission(draft.value, draft.images, composerDraftKey, draft.filePaths);
    } catch (e) {
      console.error("Failed to update queued message:", e);
      addNotice({ type: "error", message: t("chat.queueActionFailed") });
    }
  }, [addNotice, composerDraftKey, restoreSubmission, t]);

  const handleThinkingLevelChange = useCallback(async (level: ThinkingLevelOption) => {
    const version = ++thinkingChangeVersionRef.current;
    const pendingSession = ensuringNewSessionRef.current;
    if (isNew && !sessionIdRef.current && !pendingSession) {
      const model = newSessionModelOverrideRef.current ?? newSessionDefaultModel;
      const available = model && modelThinkingLevels[`${model.provider}:${model.modelId}`];
      const effective = available ? resolveThinkingLevelOption(level, available) : level;
      thinkingLevelOverrideRef.current = effective;
      setThinkingLevel(effective);
      notifyThinkingFallback(level, effective);
      return;
    }
    const change = Promise.resolve(pendingThinkingChangeRef.current).then(async () => {
      try {
        const sid = sessionIdRef.current ?? await pendingSession;
        if (!sid || !sessionHookMountedRef.current) return;
        const result = await sendAgentCommand<{ thinkingLevel: ThinkingLevelOption }>(sid, { type: "set_thinking_level", level });
        if (sessionIdRef.current !== sid || thinkingChangeVersionRef.current !== version) return;
        setThinkingLevel(result.thinkingLevel);
        if (isNew) thinkingLevelOverrideRef.current = result.thinkingLevel;
        notifyThinkingFallback(level, result.thinkingLevel);
      } catch (e) {
        console.error("Failed to set thinking level:", e);
        if (thinkingChangeVersionRef.current === version) addNotice({ type: "error", message: t("chat.thinkingChangeFailed") });
      }
    });
    pendingThinkingChangeRef.current = change;
    await change;
    if (pendingThinkingChangeRef.current === change) pendingThinkingChangeRef.current = null;
  }, [addNotice, isNew, modelThinkingLevels, newSessionDefaultModel, notifyThinkingFallback, t]);

  const handleWorkModeChange = useCallback(async (mode: WorkMode) => {
    const sid = sessionIdRef.current;
    if (!sid || previewOnly || session?.relation?.kind === "subagent") return;
    const change = (async () => {
      const next = await sendAgentCommand<SessionWorkMode>(sid, { type: "set_work_mode", mode });
      if (!sessionHookMountedRef.current || sessionIdRef.current !== sid) return;
      const previous = workModeRef.current?.sid === sid ? workModeRef.current.state : undefined;
      updateWorkMode(sid, next);
      if (previous?.workMode !== next.workMode && (previous?.workModeRevision ?? -1) < next.workModeRevision) {
        setSlashCommands([]);
        void loadTools(sid);
      }
    })();
    pendingWorkModeChangeRef.current = change;
    try {
      await change;
    } finally {
      if (pendingWorkModeChangeRef.current === change) pendingWorkModeChangeRef.current = null;
    }
  }, [loadTools, previewOnly, session?.relation?.kind, updateWorkMode]);

  const handleGoalChange = useCallback(async (action: SessionGoalAction) => {
    if (!goalsEnabled || pendingGoalChangeRef.current) return;
    if (action.type === "resume" && (agentRunningRef.current || bashRunningRef.current)) {
      throw new Error("The session is busy");
    }
    const change = (async () => {
      const sid = sessionIdRef.current ?? await ensureNewSession();
      if (!sid || !sessionHookMountedRef.current || sessionIdRef.current !== sid) {
        throw new Error("No active session for the goal");
      }
      if (action.type === "resume" || (isNew && composerWorkMode === "goal")) await handleWorkModeChange("goal");
      const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/goal`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, expectedRevision: sessionGoal?.revision ?? null }),
      });
      const result = await res.json() as { goal?: SessionGoal | null; code?: string };
      if (res.ok || result.code === "goal_conflict") updateGoalState(sid, result.goal ?? null);
      if (!res.ok) throw new Error(result.code ?? `HTTP ${res.status}`);
      if (action.type === "pause" && agentRunningRef.current && sessionIdRef.current === sid
        && workModeRef.current?.sid === sid && workModeRef.current.state.workMode === "goal") {
        await sendAgentCommand(sid, { type: "abort" });
      }
      if (isNew && sessionHookMountedRef.current && sessionIdRef.current === sid) {
        await loadSession(sid);
        promoteNewSession(0, result.goal?.objective);
      }
      return sid;
    })();
    pendingGoalChangeRef.current = change;
    let sid: string;
    try {
      sid = await change;
    } finally {
      if (pendingGoalChangeRef.current === change) pendingGoalChangeRef.current = null;
    }
    if (action.type === "resume" && sessionHookMountedRef.current && sessionIdRef.current === sid) {
      await handleSend(t("chat.goal.continuePrompt"), undefined, false);
    }
  }, [composerWorkMode, ensureNewSession, goalsEnabled, handleSend, handleWorkModeChange, isNew, loadSession, promoteNewSession, sessionGoal?.revision, t, updateGoalState]);

  const handleToolPresetChange = useCallback(async (preset: ToolPreset, { remember = true } = {}) => {
    if (standalone) return preset === "none";
    if (toolPresetChangePendingRef.current || agentRunningRef.current || bashRunningRef.current || isCompacting) return false;
    toolPresetChangePendingRef.current = true;
    setToolPresetChanging(true);
    try {
      const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
      if (!sessionHookMountedRef.current || sessionIdRef.current !== sid) return false;
      const result = sid ? await sendAgentCommand<{ sessionId?: string; recreated?: boolean }>(sid, {
        type: "set_tools",
        toolNames: getToolNamesForPreset(preset),
      }) : null;
      if (!sessionHookMountedRef.current || sessionIdRef.current !== sid) return false;
      if (remember) setPreferredToolPreset(preset);
      setToolPresetState(preset);
      if (!sid) return true;
      const activeSessionId = result?.sessionId ?? sid;
      if (activeSessionId !== sid || result?.recreated) {
        cancelEventStreamGrace();
        closeEvents();
        sessionIdRef.current = activeSessionId;
        if (result?.recreated && sessionPropIdRef.current === activeSessionId) {
          maintainEventsConnected(activeSessionId);
        }
      }
      setSlashCommands([]);
      setExtensionStatuses([]);
      setExtensionWidgets([]);
      const [state] = await Promise.all([
        sendAgentCommand<AgentStateResponse>(activeSessionId, { type: "get_state" }).catch((error) => {
          console.error("Failed to refresh state after changing tools:", error);
          return null;
        }),
        loadTools(activeSessionId),
      ]);
      if (state && sessionHookMountedRef.current && sessionIdRef.current === activeSessionId) {
        setSystemPrompt(state.systemPrompt ?? "");
        syncLiveModel(state);
      }
      return sessionHookMountedRef.current && sessionIdRef.current === activeSessionId;
    } catch (e) {
      console.error("Failed to set tools:", e);
      if (sessionHookMountedRef.current) addNotice({ type: "error", message: t("tools.presetChangeFailed") });
      return false;
    } finally {
      toolPresetChangePendingRef.current = false;
      if (sessionHookMountedRef.current) setToolPresetChanging(false);
    }
  }, [addNotice, cancelEventStreamGrace, closeEvents, isCompacting, loadTools, maintainEventsConnected, setToolPresetState, standalone, syncLiveModel, t]);

  const scrollToMessage = useCallback((element: HTMLElement, viewportOffset = 16) => {
    const container = scrollContainerRef.current;
    if (!container) return;
    if (liveFollowFrameRef.current !== null) {
      cancelAnimationFrame(liveFollowFrameRef.current);
      liveFollowFrameRef.current = null;
    }
    initialScrollDoneRef.current = true;
    pendingScrollToUserRef.current = false;
    isNearBottomRef.current = false;
    setPromptAnchorActive(false);
    container.scrollTo({
      top: element.getBoundingClientRect().top
        - container.getBoundingClientRect().top
        + container.scrollTop
        - viewportOffset,
      behavior: "instant",
    });
    previousScrollTopRef.current = container.scrollTop;
  }, []);

  const scrollUserMsgToTop = useCallback(() => {
    const container = scrollContainerRef.current;
    const el = lastUserMsgRef.current;
    if (!container || !el) return;
    const elAbsTop = el.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
    const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
    const targetTop = Math.min(Math.max(0, elAbsTop - 16), maxScrollTop);

    if (liveFollowFrameRef.current !== null) {
      cancelAnimationFrame(liveFollowFrameRef.current);
      liveFollowFrameRef.current = null;
    }
    isNearBottomRef.current = true;
    previousScrollTopRef.current = targetTop;
    container.scrollTo({ top: targetTop, behavior: "auto" });
  }, []);

  const handleScrollPositionChange = useCallback(() => {
    const container = scrollContainerRef.current;
    if (container) {
      const { scrollTop, clientHeight, scrollHeight } = container;
      const isAgentRunning = agentRunningRef.current;
      const wasAttached = isNearBottomRef.current;
      const isAttached = getLiveFollowAttached(
        wasAttached,
        previousScrollTopRef.current,
        scrollTop,
        clientHeight,
        scrollHeight,
        isAgentRunning
          ? CHAT_SCROLL_REATTACH_TOLERANCE
          : CHAT_SCROLL_TAIL_TOLERANCE,
      );
      isNearBottomRef.current = isAttached;
      previousScrollTopRef.current = scrollTop;
      if (!wasAttached && isAttached && isAgentRunning) {
        scrollToBottom("auto");
      } else if (!isAttached && liveFollowFrameRef.current !== null) {
        cancelAnimationFrame(liveFollowFrameRef.current);
        liveFollowFrameRef.current = null;
      }
    }
  }, [scrollToBottom]);

  // When an active SSE stream drops and reconnects, reconcile any messages,
  // tool results, or completion events missed while disconnected.
  readAfterReattachRef.current = (sid: string) => {
    void loadSession(sid, false, true).then((agentState) => {
      if (!sessionHookMountedRef.current || sessionIdRef.current !== sid) return;
      const state = agentState?.state;
      const live = Boolean(agentState?.running && (state?.isStreaming || state?.isPromptRunning));
      if (live && state) {
        if (syncRunActivity(state.runActivity, state.isStreaming ? "waiting_model" : "running_command")) {
          sdkAgentActiveRef.current = Boolean(state.isStreaming);
          rpcPromptPendingRef.current = Boolean(state.isPromptRunning);
          agentRunningRef.current = true;
          setAgentRunning(true);
        }
        if (state.isBashRunning && !bashRunningRef.current) {
          bashRunningRef.current = true;
          setBashRunning(true);
          void waitForBashSettlement(sid);
        }
      } else if (agentState && agentRunningRef.current) {
        // The run finished while the stream was down; confirm and settle cleanly.
        void waitForPromptSettlement(sid);
      }
      if (state?.isCompacting !== undefined) setIsCompacting(state.isCompacting);
    });
  };

  // Load session on mount
  useEffect(() => {
    sessionHookMountedRef.current = true;
    setAvailableTools([]);
    if (session) {
      sessionIdRef.current = session.id;
      loadSession(session.id, true, true).then((agentState) => {
        if (!sessionHookMountedRef.current || sessionIdRef.current !== session.id) return;
        if (agentState?.running) {
          if (!previewOnly) loadTools(session.id);
          if ((agentState.state?.isStreaming || agentState.state?.isPromptRunning)
            && syncRunActivity(agentState.state.runActivity, agentState.state.isStreaming ? "waiting_model" : "running_command")) {
            sdkAgentActiveRef.current = Boolean(agentState.state.isStreaming);
            rpcPromptPendingRef.current = Boolean(agentState.state.isPromptRunning);
            agentRunningRef.current = true;
            setAgentRunning(true);
            dispatch({ type: "resume" });
            if (!agentState.state.isStreaming && agentState.state.isPromptRunning) {
              void waitForPromptSettlement(session.id);
            }
          }
          if (agentState.state?.isBashRunning) {
            bashRunningRef.current = true;
            setBashRunning(true);
            void waitForBashSettlement(session.id);
          }
        }
        if (agentState?.state) {
          if (agentState.state.isCompacting !== undefined) setIsCompacting(agentState.state.isCompacting);
          if (agentState.state.contextUsage !== undefined) setContextUsage(agentState.state.contextUsage ?? null);
          if (agentState.state.systemPrompt !== undefined) setSystemPrompt(agentState.state.systemPrompt ?? null);
          if (agentState.state.thinkingLevel !== undefined) setThinkingLevel((agentState.state.thinkingLevel as ThinkingLevelOption) ?? "auto");
          if (agentState.state.extensionStatuses !== undefined) setExtensionStatuses(agentState.state.extensionStatuses ?? []);
          if (agentState.state.extensionWidgets !== undefined) setExtensionWidgets(agentState.state.extensionWidgets ?? []);
          if (agentState.state.queuedMessages !== undefined) setQueuedMessages(normalizeQueuedMessages(agentState.state.queuedMessages));
        }
        setLoading(false);
      });
    }
    return () => {
      sessionHookMountedRef.current = false;
      const abandonedDraftKey = isNew ? newSessionDraftKey : null;
      if (abandonedDraftKey) {
        queueMicrotask(() => {
          if (!sessionHookMountedRef.current && !newSessionPromotedRef.current) {
            clearDraft(abandonedDraftKey);
          }
        });
      }
      if (liveFollowFrameRef.current !== null) {
        cancelAnimationFrame(liveFollowFrameRef.current);
        liveFollowFrameRef.current = null;
      }
      bashRecoveryIdRef.current += 1;
      cancelEventStreamGrace();
      closeEvents();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Set up observation after the mount effect has restored the mounted flag.
  // React can replay both effects after cleanup on a fresh page load in dev.
  useEffect(() => {
    const sid = session?.id;
    if (!sid || !observeSession) return;
    maintainEventsConnected(sid);
    return () => {
      if (sessionIdRef.current === sid) eventConnectionRef.current?.close();
    };
  }, [maintainEventsConnected, observeSession, session?.id]);

  useEffect(() => {
    onSystemPromptChange?.(systemPrompt);
  }, [systemPrompt, onSystemPromptChange]);

  useEffect(() => {
    onSystemInfoLoaderChange?.(loadSystemInfo);
    return () => onSystemInfoLoaderChange?.(null);
  }, [loadSystemInfo, onSystemInfoLoaderChange]);

  useEffect(() => {
    if (!onBranchDataChange) return;
    onBranchDataChange(data?.tree ?? [], activeLeafId, handleLeafChange);
  }, [data?.tree, activeLeafId, handleLeafChange, onBranchDataChange]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    previousScrollTopRef.current = container.scrollTop;
    container.addEventListener("scroll", handleScrollPositionChange, { passive: true });
    return () => {
      container.removeEventListener("scroll", handleScrollPositionChange);
    };
  }, [messages.length, loading, handleScrollPositionChange]);

  useEffect(() => {
    if (!agentRunning) setPromptAnchorActive(false);
  }, [agentRunning]);

  useLayoutEffect(() => {
    if (messages.length > 0) {
      if (!scrollContainerRef.current) return;
      if (pendingScrollToUserRef.current) {
        pendingScrollToUserRef.current = false;
        initialScrollDoneRef.current = true;
        scrollUserMsgToTop();
      } else if (!initialScrollDoneRef.current) {
        initialScrollDoneRef.current = true;
        scrollToBottom("instant");
      } else if (!agentRunningRef.current && isNearBottomRef.current) {
        scrollToBottom("auto");
      }
    }
  }, [messages.length, loading, agentRunning, scrollToBottom, scrollUserMsgToTop]);

  useEffect(() => {
    if (previewOnly) return;
    const controller = new AbortController();
    const updated = () => {
      void loadModels(controller.signal).catch(() => {});
      const sid = sessionIdRef.current;
      if (sid) void refreshLiveContextUsage(sid, controller.signal).catch(() => {});
    };
    window.addEventListener("relay-config-updated", updated);
    window.addEventListener("models-config-updated", updated);
    return () => {
      controller.abort();
      window.removeEventListener("relay-config-updated", updated);
      window.removeEventListener("models-config-updated", updated);
    };
  }, [loadModels, previewOnly, refreshLiveContextUsage]);

  // Load the model list with bounded retries; loadModels exposes each failure.
  useEffect(() => {
    if (previewOnly) return;
    const controller = new AbortController();
    (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          await loadModels(controller.signal);
          return;
        } catch (e) {
          if (controller.signal.aborted) return;
          if (e instanceof DOMException && e.name === "AbortError") return;
          if (attempt >= MODELS_RETRY_DELAYS_MS.length) return;
          await delay(MODELS_RETRY_DELAYS_MS[attempt]);
          if (controller.signal.aborted) return;
        }
      }
    })();
    return () => controller.abort();
  }, [loadModels, modelsRefreshKey, previewOnly]);

  useEffect(() => {
    if (!compactResult) return;
    const t = setTimeout(() => setCompactResult(null), 6000);
    return () => clearTimeout(t);
  }, [compactResult]);

  // Pause notice expiry while hovered or focused.
  // The remainingMs/startedAt/oldestId refs implement a true pause-and-resume instead of resetting the 5s timer.
  const [pausedNoticeId, setPausedNoticeId] = useState<string | null>(null);
  const noticeRemainingMsRef = useRef(NOTICE_VISIBLE_MS);
  const noticeTimerStartedAtRef = useRef<number | null>(null);
  const noticeOldestIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (noticeState.visible.length === 0) {
      noticeOldestIdRef.current = null;
      return;
    }
    const exiting = noticeState.visible.find((notice) => notice.exiting);
    if (exiting) {
      const t = setTimeout(() => {
        dispatchNotice({ type: "remove", id: exiting.id });
      }, NOTICE_EXIT_ANIMATION_MS);
      return () => clearTimeout(t);
    }
    const oldest = noticeState.visible[0];
    if (!oldest) return;
    // Oldest visible notice changed; restart the countdown
    if (noticeOldestIdRef.current !== oldest.id) {
      noticeOldestIdRef.current = oldest.id;
      noticeRemainingMsRef.current = NOTICE_VISIBLE_MS;
    }
    if (noticeState.visible.some((notice) => notice.id === pausedNoticeId)) return;
    noticeTimerStartedAtRef.current = Date.now();
    const t = setTimeout(() => {
      dispatchNotice({ type: "mark_oldest_exiting" });
    }, noticeRemainingMsRef.current);
    return () => {
      clearTimeout(t);
      // Accrue the elapsed time so the countdown resumes from the remaining time
      if (noticeTimerStartedAtRef.current !== null) {
        noticeRemainingMsRef.current = Math.max(
          0,
          noticeRemainingMsRef.current - (Date.now() - noticeTimerStartedAtRef.current),
        );
        noticeTimerStartedAtRef.current = null;
      }
    };
  }, [noticeState.visible, pausedNoticeId]);

  useEffect(() => {
    setSessionStatsOverride(null);
  }, [messages.length, contextUsage?.tokens, contextUsage?.percent, contextUsage?.contextWindow]);

  return {
    // State
    data, loading, error, activeLeafId, messages, activeToolResults, liveSubagents, entryIds, historyCursor, hasEarlierMessages, streamState,
    agentRunning, modelNames, modelList, modelError, modelScopeWarnings, modelThinkingLevels, modelThinkingLevelMaps, newSessionModel, toolPreset, toolPresetChanging, thinkingLevel,
    retryInfo, contextUsage, systemPrompt, forkingEntryId,
    isCompacting, compactError, compactResult, currentModel, displayModel, modelSwitching, sessionStats,
    slashCommands, slashCommandsLoading, availableTools, queuedMessages,
    notices: noticeState.visible, extensionDialog, extensionCustomUi, extensionStatuses, extensionWidgets, respondToExtensionUi, sendExtensionCustomInput, answerExtensionCustomUi, sendExtensionCardMessage, fallbackExtensionCard,
    isAutoModelSelection: isNew && newSessionModel === null,
    agentPhase,
    activeRunStartedAt: runClock?.startedAt ?? null,
    runLastActivityAt: runClock?.lastActivityAt ?? null,
    isNew,
    promptAnchorActive,
    sessionGoal, goalsEnabled, goalLoading, goalLoadError, loadGoal,
    activeComputerUseApprovalPolicy,
    // Refs
    sessionIdRef, scrollContainerRef,
    lastUserMsgRef, pendingScrollToUserRef, initialScrollDoneRef,
    // Actions
    handleSend, handleAbort, handleFork, handleNavigate, handleModelChange,
    handleFollowUp, handleAbortCompaction,
    handleQueueAction,
    handleBuiltinSlashCommand,
    setNoticePaused: setPausedNoticeId,
    handleToolPresetChange, handleThinkingLevelChange, handleWorkModeChange, handleGoalChange, loadTools, loadSlashCommands, setActiveLeafId, setData, setMessages, loadContext,
    scrollToBottom, scrollUserMsgToTop, scrollToMessage,
    dispatch, setAgentRunning, setForkingEntryId,
    bashRunning, pendingBash,
    // Subscriptions
    handleAgentEventRef,
  };
}
