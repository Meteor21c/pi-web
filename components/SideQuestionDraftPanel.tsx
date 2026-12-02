"use client";

import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { ChatInput, type ChatInputHandle } from "./ChatInput";
import type { ModelSelectorOption } from "./ModelSelector";
import { ModelSelector } from "./ModelSelector";

export const SIDE_QUESTION_DRAFT_TAB = "side-chat-draft";

export interface SideQuestionDraft {
  id: string;
  parentId: string;
  entryId: string;
  quote: string;
  cwd: string;
  standalone: boolean;
  approvalPolicy: "ask" | "full";
}

interface Props {
  draft: SideQuestionDraft;
  onSubmit: (question: string, model: { provider: string; modelId: string } | null) => Promise<void>;
}

export function SideQuestionDraftPanel({ draft, onSubmit }: Props) {
  const { t } = useI18n();
  const input = useRef<ChatInputHandle>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [options, setOptions] = useState<ModelSelectorOption[]>([]);
  const [model, setModel] = useState<{ provider: string; modelId: string } | null>(null);

  useEffect(() => {
    input.current?.insertIfEmpty("");
    const controller = new AbortController();
    const params = new URLSearchParams(draft.standalone ? { standalone: "1" } : { cwd: draft.cwd });
    void fetch(`/api/models?${params}`, { cache: "no-store", signal: controller.signal })
      .then(async (result) => {
        if (!result.ok) return;
        const body = await result.json() as { modelList?: Array<Omit<ModelSelectorOption, "modelId"> & { id: string }> };
        if (!controller.signal.aborted) setOptions((body.modelList ?? []).map(({ id, ...item }) => ({ ...item, modelId: id })));
      }).catch(() => { /* The parent model is available while loading the catalogue fails. */ });
    return () => controller.abort();
  }, [draft.cwd, draft.standalone]);

  const submit = async (question: string) => {
    if (pending.current || !question.trim()) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(question, model);
    } catch {
      input.current?.restoreSubmission(question);
      setError(t("chat.quoteForkFailed"));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  return <section className="flex h-full min-h-0 flex-col" aria-label={t("chat.sideQuestionTab")}>
    <div className="min-h-0 flex-1" />
    <div className="mx-3 mb-3 min-w-0 rounded-2xl border border-border bg-assistant-bg px-3 py-2">
      <blockquote className="mb-2 max-h-36 overflow-y-auto whitespace-pre-wrap break-words border-l-2 border-accent/40 pl-3 text-sm text-text-muted">{draft.quote}</blockquote>
      <ChatInput ref={input} compact isStreaming={false} submissionDisabled={busy}
        messagePlaceholder={t("chat.quoteQuestion")} onSend={(message) => void submit(message)} onAbort={() => {}} />
      {options.length > 0 && <ModelSelector options={options} value={model} disabled={busy}
        emptyLabel={t("chat.sideQuestionSourceModel")} onChange={(provider, modelId) => setModel({ provider, modelId })}
        onClear={() => setModel(null)} />}
      {error && <p role="alert" className="mt-1 text-xs text-red-500">{error}</p>}
    </div>
  </section>;
}
