import { isComputerUseApprovalPolicy, type ComputerUseApprovalPolicy } from "./computer-use-approval-policy";
import type { AgentMessage, SessionEntry, SessionInfo } from "./types";

export const SESSION_SIDE_QUESTION_TYPE = "meteoragent-side-question-v1";
export const SIDE_QUESTION_APPROVAL_TYPE = "meteoragent-side-question-approval-v1";

export function isSideQuestionDivider(message: AgentMessage): boolean {
  return message.role === "custom" && message.customType === SESSION_SIDE_QUESTION_TYPE;
}

export function readSideQuestionParent(
  entry: { type?: unknown; customType?: unknown; data?: unknown },
  sessionId: string,
): string | undefined {
  if (entry.type !== "custom" || entry.customType !== SESSION_SIDE_QUESTION_TYPE) return;
  const data = entry.data as { sessionId?: unknown; parentSessionId?: unknown } | undefined;
  if (data?.sessionId === sessionId && typeof data.parentSessionId === "string"
    && data.parentSessionId && data.parentSessionId !== sessionId) return data.parentSessionId;
}

export interface SideQuestionMeta {
  parentSessionId: string;
  approvalPolicy: ComputerUseApprovalPolicy;
}

export function readSideQuestionMeta(entries: readonly SessionEntry[], sessionId: string): SideQuestionMeta | undefined {
  for (const entry of entries) {
    const parentSessionId = readSideQuestionParent(entry, sessionId);
    if (!parentSessionId || entry.type !== "custom") continue;
    const policy = (entry.data as { approvalPolicy?: unknown }).approvalPolicy;
    return { parentSessionId, approvalPolicy: isComputerUseApprovalPolicy(policy) ? policy : "ask" };
  }
}

export function readSideQuestionApproval(entries: readonly SessionEntry[], sessionId: string): ComputerUseApprovalPolicy | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.type !== "custom" || entry.customType !== SIDE_QUESTION_APPROVAL_TYPE) continue;
    const data = entry.data as { sessionId?: unknown; approvalPolicy?: unknown } | undefined;
    if (data?.sessionId === sessionId && isComputerUseApprovalPolicy(data.approvalPolicy)) return data.approvalPolicy;
  }
}

export function sideQuestionParent(session: SessionInfo, legacyIds: ReadonlySet<string>): string | undefined {
  if (session.relation?.kind === "side-question") return session.relation.parentSessionId;
  if (session.relation?.kind === "fork" && legacyIds.has(session.id)) return session.relation.originSessionId;
}

/** Associate side conversations with a visible root. Orphans remain accessible. */
export function groupSideQuestions(sessions: readonly SessionInfo[], legacyIds: ReadonlySet<string>): {
  children: Map<string, SessionInfo[]>;
  nestedIds: Set<string>;
} {
  const visibleIds = new Set(sessions.filter((session) => session.relation?.kind !== "subagent").map(({ id }) => id));
  const parentById = new Map<string, string>();
  for (const session of sessions) {
    const parent = sideQuestionParent(session, legacyIds);
    if (parent && visibleIds.has(parent) && parent !== session.id) parentById.set(session.id, parent);
  }
  const children = new Map<string, SessionInfo[]>();
  const nestedIds = new Set<string>();
  for (const session of sessions) {
    let ancestor = parentById.get(session.id);
    const visited = new Set([session.id]);
    while (ancestor && parentById.has(ancestor) && !visited.has(ancestor)) {
      visited.add(ancestor);
      ancestor = parentById.get(ancestor);
    }
    if (!ancestor || visited.has(ancestor)) continue;
    const siblings = children.get(ancestor) ?? [];
    siblings.push(session);
    children.set(ancestor, siblings);
    nestedIds.add(session.id);
  }
  return { children, nestedIds };
}

export function sideQuestionTitle(question: string): string {
  return Array.from(question.trim().replace(/\s+/g, " ")).slice(0, 60).join("");
}
