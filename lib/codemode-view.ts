export const CODEMODE_TOOL_NAME = "codemode";

export type CodemodeCallStatus = "running" | "ok" | "error" | "cancelled";

export interface CodemodeCallView {
  id: string;
  name: string;
  args: string;
  status: CodemodeCallStatus;
  durationMs?: number;
  error?: string;
  cost?: number;
}

export interface CodemodeCalls {
  calls: CodemodeCallView[];
  omitted: number;
}

const STATUSES = new Set<string>(["running", "ok", "error", "cancelled"]);
const SCRIPT_HEADER = /^Script (completed|failed)\nWall time ([\d.]+) seconds\nOutput:\n$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function codemodeScript(input: unknown): string | null {
  return isRecord(input) && typeof input.code === "string" ? input.code : null;
}

function toCall(value: unknown): CodemodeCallView | null {
  if (!isRecord(value) || typeof value.name !== "string") return null;
  const status = typeof value.status === "string" && STATUSES.has(value.status)
    ? value.status as CodemodeCallStatus
    : "ok";
  const durationMs = finiteNumber(value.durationMs);
  const cost = finiteNumber(value.cost);
  return {
    id: typeof value.id === "string" ? value.id : "",
    name: value.name,
    args: typeof value.args === "string" ? value.args : "",
    status,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(typeof value.error === "string" && value.error ? { error: value.error } : {}),
    ...(cost !== undefined && cost > 0 ? { cost } : {}),
  };
}

export function codemodeCalls(details: unknown): CodemodeCalls {
  if (!isRecord(details) || !Array.isArray(details.calls)) return { calls: [], omitted: 0 };
  const calls = details.calls.flatMap((call) => {
    const view = toCall(call);
    return view ? [view] : [];
  });
  const omitted = finiteNumber(details.omittedCalls);
  return { calls, omitted: omitted !== undefined && omitted > 0 ? Math.floor(omitted) : 0 };
}

export function stripCodemodeHeader<T extends { type: string; text?: string }>(content: readonly T[]): T[] {
  const [first, ...rest] = content;
  return first?.type === "text" && typeof first.text === "string" && SCRIPT_HEADER.test(first.text)
    ? rest
    : [...content];
}

export function formatCodemodeDuration(ms: number | undefined): string {
  if (ms === undefined) return "";
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

export function formatCodemodeCost(cost: number): string {
  return `$${cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`;
}
