"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type {
  CodemodeUiMode,
  CodemodeUiSettings,
  McpExposure,
  McpScope,
  McpServerRecord,
  McpTestResult,
} from "@/lib/mcp-config";
import { getLastSettingsSelection, setLastSettingsSelection } from "@/lib/settings-navigation";
import {
  ConfigButton,
  ConfigDetail,
  ConfigDetailActions,
  ConfigDetailHeader,
  ConfigDetailHeaderInfo,
  ConfigDetailStack,
  ConfigEmptyState,
  ConfigField,
  ConfigListAction,
  ConfigPanelShell,
  ConfigSidebar,
  ConfigSidebarGroupLabel,
  ConfigSidebarItem,
  ConfigSidebarList,
  ConfigSidebarText,
  ConfigSplitView,
  ConfigStatusDot,
  ConfigSwitch,
} from "./SettingsUi";

interface McpApiResponse {
  servers?: McpServerRecord[];
  errors?: string[];
  codemode?: CodemodeUiSettings;
  projectTrusted?: boolean;
  disabledByOperator?: boolean;
  removed?: { name: string; scope: McpScope; previousConfig: Record<string, unknown> };
  error?: string;
}

const EXPOSURES: McpExposure[] = ["codemode", "deferred", "direct", "hidden"];
const CODEMODE_MODES: CodemodeUiMode[] = ["auto", "on", "only", "off"];

function serverKey(server: Pick<McpServerRecord, "scope" | "name">): string {
  return `${server.scope}:${server.name}`;
}

export function McpConfig({
  cwd,
  onClose,
  onReloaded,
  embedded = false,
}: {
  cwd: string | null;
  onClose: () => void;
  onReloaded?: () => void;
  embedded?: boolean;
}) {
  const { t } = useI18n();
  const [servers, setServers] = useState<McpServerRecord[]>([]);
  const [configErrors, setConfigErrors] = useState<string[]>([]);
  const [codemode, setCodemode] = useState<CodemodeUiSettings>({ mode: "auto", inlineBudget: 0 });
  const [projectTrusted, setProjectTrusted] = useState(true);
  const [disabledByOperator, setDisabledByOperator] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(() => getLastSettingsSelection("mcp", cwd));
  const [adding, setAdding] = useState(false);
  const [importText, setImportText] = useState("");
  const [importScope, setImportScope] = useState<McpScope>("global");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, McpTestResult>>({});
  const [undoItem, setUndoItem] = useState<{ name: string; scope: McpScope; previousConfig: Record<string, unknown> } | null>(null);
  const undoTimerRef = useRef<number | null>(null);

  const selected = useMemo(
    () => servers.find((item) => serverKey(item) === selectedKey) ?? null,
    [servers, selectedKey],
  );

  const applyResponse = useCallback((data: McpApiResponse, preferredKey?: string | null) => {
    const nextServers = data.servers ?? [];
    setServers(nextServers);
    setConfigErrors(data.errors ?? []);
    if (data.codemode) setCodemode(data.codemode);
    if (typeof data.projectTrusted === "boolean") setProjectTrusted(data.projectTrusted);
    if (typeof data.disabledByOperator === "boolean") setDisabledByOperator(data.disabledByOperator);
    setSelectedKey((current) => {
      const target = preferredKey !== undefined ? preferredKey : current;
      if (target && nextServers.some((item) => serverKey(item) === target)) return target;
      return nextServers[0] ? serverKey(nextServers[0]) : null;
    });
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const query = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
      const response = await fetch(`/api/mcp${query}`, { cache: "no-store" });
      const data = await response.json() as McpApiResponse;
      if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
      applyResponse(data);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [applyResponse, cwd]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (selectedKey) setLastSettingsSelection("mcp", selectedKey, cwd);
  }, [cwd, selectedKey]);
  useEffect(() => () => {
    if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
  }, []);

  const mutate = async (method: "POST" | "DELETE", body: Record<string, unknown>, preferredKey?: string | null) => {
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      const response = await fetch("/api/mcp", {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, ...(cwd ? { cwd } : {}) }),
      });
      const data = await response.json() as McpApiResponse;
      if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
      applyResponse(data, preferredKey);
      onReloaded?.();
      return data;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const handleImport = async () => {
    const data = await mutate("POST", { action: "import", scope: importScope, raw: importText });
    if (data) {
      setImportText("");
      setAdding(false);
      setStatusMessage(t("mcp.savedReloadHint"));
    }
  };

  const handleSaveCodemode = async (next: CodemodeUiSettings) => {
    setCodemode(next);
    const data = await mutate("POST", { action: "codemode", mode: next.mode, inlineBudget: next.inlineBudget });
    if (data) setStatusMessage(t("mcp.savedReloadHint"));
  };

  const handlePatch = async (
    server: McpServerRecord,
    patch: { enabled?: boolean; exposure?: McpExposure; projectOverride?: boolean },
  ) => {
    const data = await mutate("POST", {
      action: "patch",
      name: server.name,
      scope: server.scope,
      ...patch,
    }, serverKey(server));
    if (data) setStatusMessage(t("mcp.savedReloadHint"));
  };

  const handleDelete = async (server: McpServerRecord) => {
    const data = await mutate("DELETE", { name: server.name, scope: server.scope }, null);
    if (data?.removed) {
      setUndoItem(data.removed);
      if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = window.setTimeout(() => setUndoItem(null), 10_000);
    }
  };

  const handleUndoDelete = async () => {
    if (!undoItem) return;
    const item = undoItem;
    setUndoItem(null);
    await mutate("POST", {
      action: "restore",
      name: item.name,
      scope: item.scope,
      config: item.previousConfig,
    }, `${item.scope}:${item.name}`);
  };

  const handleTest = async (server: McpServerRecord) => {
    const key = serverKey(server);
    setTestingKey(key);
    setError(null);
    try {
      const response = await fetch("/api/mcp/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: server.name, scope: server.scope, ...(cwd ? { cwd } : {}) }),
      });
      const result = await response.json() as McpTestResult;
      setTestResults((prev) => ({ ...prev, [key]: result }));
    } catch (cause) {
      setTestResults((prev) => ({
        ...prev,
        [key]: { ok: false, tools: [], resourceCount: 0, error: cause instanceof Error ? cause.message : String(cause) },
      }));
    } finally {
      setTestingKey(null);
    }
  };

  const content = (
    <div className="flex h-full min-h-0 flex-col gap-3">
      {disabledByOperator && (
        <div role="alert" className="rounded-md border border-border bg-bg-panel px-3 py-2 text-xs text-text-muted">
          {t("mcp.disabledByOperator")}
        </div>
      )}
      {!projectTrusted && cwd && (
        <div role="status" className="rounded-md border border-border bg-bg-panel px-3 py-2 text-xs text-text-muted">
          {t("mcp.projectUntrusted")}
        </div>
      )}
      {error && (
        <div role="alert" className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-400">
          {error}
        </div>
      )}
      {configErrors.map((item) => (
        <div key={item} role="alert" className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
          {item}
        </div>
      ))}
      {undoItem && (
        <div role="status" className="flex items-center justify-between gap-2 rounded-md border border-border bg-bg-panel px-3 py-2 text-xs text-text">
          <span>{t("mcp.removedNotice", { name: undoItem.name })}</span>
          <ConfigButton size="small" disabled={busy} onClick={() => void handleUndoDelete()}>
            {t("mcp.undo")}
          </ConfigButton>
        </div>
      )}
      {statusMessage && (
        <div role="status" className="text-xs text-text-muted">{statusMessage}</div>
      )}

      {/* Code Mode section */}
      <div className="rounded-lg border border-border bg-bg-panel px-3.5 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <strong className="block text-xs text-text">{t("mcp.codemodeTitle")}</strong>
            <span className="text-[11px] text-text-muted">{t("mcp.codemodeDescription")}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label={t("mcp.codemodeTitle")}
              value={codemode.mode}
              disabled={busy}
              onChange={(event) => void handleSaveCodemode({ ...codemode, mode: event.target.value as CodemodeUiMode })}
              className="h-8 rounded border border-border bg-bg px-2 text-xs text-text"
            >
              {CODEMODE_MODES.map((mode) => (
                <option key={mode} value={mode}>{t(`mcp.codemodeMode.${mode}`)}</option>
              ))}
            </select>
            <label className="flex items-center gap-1.5 text-[11px] text-text-muted">
              <span>{t("mcp.codemodeBudget")}</span>
              <input
                type="number"
                min={0}
                max={32000}
                step={500}
                value={codemode.inlineBudget}
                disabled={busy}
                onChange={(event) => setCodemode((current) => ({ ...current, inlineBudget: Number(event.target.value) || 0 }))}
                onBlur={() => void handleSaveCodemode(codemode)}
                className="h-8 w-20 rounded border border-border bg-bg px-2 text-xs text-text"
              />
            </label>
          </div>
        </div>
      </div>

      <ConfigSplitView>
        <ConfigSidebar>
          <ConfigSidebarList>
            {loading ? (
              <div className="p-2.5 text-xs text-text-dim">{t("common.loading")}</div>
            ) : (["project", "global"] as const).map((scope) => {
              const scoped = servers.filter((item) => item.scope === scope);
              if (scoped.length === 0) return null;
              return (
                <div key={scope} className="config-sidebar-group">
                  <ConfigSidebarGroupLabel>{t(`mcp.scope.${scope}`)}</ConfigSidebarGroupLabel>
                  {scoped.map((server) => (
                    <ConfigSidebarItem
                      key={serverKey(server)}
                      active={!adding && selectedKey === serverKey(server)}
                      onClick={() => { setAdding(false); setSelectedKey(serverKey(server)); }}
                    >
                      <ConfigStatusDot active={server.enabled} />
                      <ConfigSidebarText className={`is-grow${server.enabled ? "" : " is-muted"}`}>
                        {server.name}
                      </ConfigSidebarText>
                      <span className="text-[10px] text-text-dim">{server.exposure}</span>
                    </ConfigSidebarItem>
                  ))}
                </div>
              );
            })}
          </ConfigSidebarList>
          <ConfigListAction active={adding} onClick={() => setAdding(true)}>
            {t("mcp.addServer")}
          </ConfigListAction>
        </ConfigSidebar>

        <ConfigDetail>
          <ConfigDetailStack className="is-fill">
            {adding ? (
              <ConfigDetailStack>
                <ConfigDetailHeader>
                  <ConfigDetailHeaderInfo>
                    <strong className="text-xs text-text">{t("mcp.addServer")}</strong>
                  </ConfigDetailHeaderInfo>
                  <ConfigDetailActions>
                    <ConfigButton size="small" onClick={() => setAdding(false)}>{t("common.cancel")}</ConfigButton>
                  </ConfigDetailActions>
                </ConfigDetailHeader>
                <ConfigField label={t("mcp.scopeLabel")}>
                  <div className="flex gap-2">
                    {(["global", "project"] as const).map((scope) => (
                      <button
                        key={scope}
                        type="button"
                        disabled={scope === "project" && !cwd}
                        onClick={() => setImportScope(scope)}
                        className={`rounded border px-3 py-1.5 text-xs ${importScope === scope ? "border-accent bg-bg-selected text-text" : "border-border bg-bg-panel text-text-muted"}`}
                      >
                        {t(`mcp.scope.${scope}`)}
                      </button>
                    ))}
                  </div>
                </ConfigField>
                <ConfigField label={t("mcp.pasteLabel")}>
                  <textarea
                    aria-label={t("mcp.pasteLabel")}
                    value={importText}
                    onChange={(event) => setImportText(event.target.value)}
                    placeholder={t("mcp.pastePlaceholder")}
                    rows={7}
                    className="w-full rounded border border-border bg-bg p-2.5 font-mono text-xs text-text"
                  />
                </ConfigField>
                <div className="flex justify-end">
                  <ConfigButton variant="primary" disabled={busy || !importText.trim()} onClick={() => void handleImport()}>
                    {t("mcp.importAction")}
                  </ConfigButton>
                </div>
              </ConfigDetailStack>
            ) : !selected ? (
              <ConfigEmptyState>{t("mcp.empty")}</ConfigEmptyState>
            ) : (
              <ConfigDetailStack>
                <ConfigDetailHeader>
                  <ConfigDetailHeaderInfo>
                    <span className={`config-scope-tag${selected.scope === "project" ? " is-project" : ""}`}>
                      {t(`mcp.scope.${selected.scope}`)}
                    </span>
                    <strong className="truncate text-xs text-text">{selected.name}</strong>
                    <span className="text-[11px] text-text-dim">{selected.transport}</span>
                  </ConfigDetailHeaderInfo>
                  <ConfigDetailActions>
                    <ConfigButton
                      size="small"
                      disabled={testingKey === serverKey(selected)}
                      onClick={() => void handleTest(selected)}
                    >
                      {testingKey === serverKey(selected) ? t("mcp.testing") : t("mcp.test")}
                    </ConfigButton>
                    <ConfigButton variant="danger" size="small" disabled={busy} onClick={() => void handleDelete(selected)}>
                      {t("common.delete")}
                    </ConfigButton>
                    <ConfigSwitch
                      checked={selected.enabled}
                      disabled={busy}
                      label={selected.enabled ? t("agents.disable") : t("agents.enable")}
                      onChange={(checked) => void handlePatch(selected, { enabled: checked })}
                    />
                  </ConfigDetailActions>
                </ConfigDetailHeader>

                <ConfigField label={t("mcp.endpointLabel")}>
                  <code className="block break-all rounded border border-border bg-bg-panel px-2.5 py-2 text-xs text-text-muted">
                    {selected.summary || "(override)"}
                  </code>
                </ConfigField>

                <ConfigField label={t("mcp.exposureLabel")}>
                  <select
                    aria-label={t("mcp.exposureLabel")}
                    value={selected.exposure}
                    disabled={busy}
                    onChange={(event) => void handlePatch(selected, { exposure: event.target.value as McpExposure })}
                    className="h-8 rounded border border-border bg-bg px-2 text-xs text-text"
                  >
                    {EXPOSURES.map((exposure) => (
                      <option key={exposure} value={exposure}>{t(`mcp.exposure.${exposure}`)}</option>
                    ))}
                  </select>
                </ConfigField>

                {selected.scope === "global" && cwd && (
                  <ConfigField label={t("mcp.projectOverrideLabel")}>
                    <div className="flex items-center justify-between gap-2 rounded border border-border bg-bg-panel px-2.5 py-2 text-xs text-text-muted">
                      <span>{t("mcp.projectOverrideHint")}</span>
                      <ConfigSwitch
                        checked={selected.hasProjectOverride ? selected.projectEnabled !== false : selected.enabled}
                        disabled={busy}
                        label={t("mcp.projectOverrideLabel")}
                        onChange={(checked) => void handlePatch(selected, { enabled: checked, projectOverride: true })}
                      />
                    </div>
                  </ConfigField>
                )}

                {testResults[serverKey(selected)] && (() => {
                  const result = testResults[serverKey(selected)];
                  return (
                    <div className={`rounded-md border px-3 py-2 text-xs ${result.ok ? "border-emerald-500/40 bg-emerald-500/10 text-text" : "border-red-500/40 bg-red-500/10 text-red-400"}`}>
                      {result.ok ? (
                        <div className="space-y-1.5">
                          <div className="font-medium">
                            {t("mcp.testSuccess", { tools: result.tools.length, resources: result.resourceCount })}
                          </div>
                          {result.tools.length > 0 && (
                            <ul className="max-h-44 space-y-1 overflow-auto text-[11px] text-text-muted">
                              {result.tools.map((tool) => (
                                <li key={tool.name} className="flex items-center gap-2">
                                  <code className="text-text">{tool.name}</code>
                                  {tool.readOnlyHint && (
                                    <span className="rounded bg-bg px-1.5 py-0.5 text-[10px] text-emerald-400">read-only</span>
                                  )}
                                  {tool.description && <span className="truncate">{tool.description}</span>}
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      ) : (
                        <div>{result.error || t("mcp.testFailed")}</div>
                      )}
                    </div>
                  );
                })()}
              </ConfigDetailStack>
            )}
          </ConfigDetailStack>
        </ConfigDetail>
      </ConfigSplitView>
    </div>
  );

  if (embedded) return content;
  return (
    <ConfigPanelShell embedded={false} title={t("common.mcp")} onClose={onClose}>
      {content}
    </ConfigPanelShell>
  );
}
