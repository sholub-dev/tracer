import { useQuery, useMutation } from "@tanstack/react-query";
import React, { useState, useRef, useEffect, useMemo, useCallback } from "react";
import type { FileUIPart, UIMessage } from "ai";
import { Loader2, Pencil, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { DEFAULT_SESSION_TITLE, SESSION_KIND, UNIFIED_SCOPE, compactionUpTo, isAnalysisMessage } from "@tracer-sh/shared";
import { Button } from "@/components/ui/button";
import { cn, singleFlight } from "@/lib/utils";
import { resolveFiles } from "../lib/attachments";
import { startupDraft } from "../lib/startup-draft";
import { useTRPC, useRpc } from "../lib/trpc";
import { parseMessages, useParsedMessages } from "../lib/chat-utils";
import { useDeleteSession, usePersistedState } from "../lib/hooks";
import { useOnResume } from "../lib/resume";
import { sessionKindKey, sessionKindLabel } from "../lib/session-kind";
import { SessionLoadError } from "../components/chat/SessionLoadError";
import { ChatCore, type ChatCoreRef } from "../components/chat/ChatCore";
import type { RenderView } from "../components/chat/MessageRow";
import { COLUMN } from "../components/chat/Transcript";
import { POST_MORTEM_PROMPT, monitorNameOf, textOf, transcriptOf } from "../components/chat/MessageView";
import { MessageActionButton, copyText } from "../components/chat/MessageActions";
import { SessionSummaryBlock } from "../components/chat/SessionSummaryBlock";
import { SourcesToggle, useEffectiveScope } from "../components/chat/SourcesToggle";
import { SessionHeader } from "../components/debug/SessionHeader";
import { CostDisplay, computeCostBreakdown, costLabel } from "../components/debug/CostDisplay";
import { EditMessageForm } from "../components/debug/EditMessageForm";
import { NewInvestigation } from "../components/debug/NewInvestigation";
import { ConfirmDialog } from "../components/common/ConfirmDialog";

const PROVIDER_KEY = "tracer:activeProvider";
const SETTLE_ATTEMPTS = 6;

function sessionMeta(kind: string | null | undefined, messages: UIMessage[]): string[] {
  if (sessionKindKey(kind) === "chat") return [];
  return [
    sessionKindLabel(kind),
    kind === SESSION_KIND.MONITOR ? monitorNameOf(messages) : undefined,
  ].filter((s): s is string => !!s);
}

function CompactBanner({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className={cn(COLUMN, "pb-3")}>
      <div role="status" className="flex items-center gap-3 rounded-lg bg-primary-tint px-4 py-2.5 text-sm text-ink-2 animate-in fade-in duration-200">
        {children}
        {action}
      </div>
    </div>
  );
}

export function Debug({ sessionId, isNew, onDeleted }: { sessionId: string; isNew: boolean; onDeleted: () => void }) {
  const trpc = useTRPC();
  // Everyone starts in the cross-provider unified scope; picking a provider is remembered across sessions.
  const [activeProvider, setActiveProvider] = usePersistedState<string>(PROVIDER_KEY, UNIFIED_SCOPE);

  const utils = useRpc();
  const markViewed = useMutation(trpc.sessions.markViewed.mutationOptions());
  const deleteSessionById = useDeleteSession({ onDeleted });
  const deleteSession = () => deleteSessionById(sessionId);

  const sessionQuery = useQuery(trpc.sessions.get.queryOptions({ id: sessionId, latest: true }, { gcTime: 60_000, enabled: !isNew }));

  // Mark the open session viewed whenever the list shows it unread (on select, or when a run finishes here).
  const listStatus = useQuery(trpc.sessions.list.queryOptions(undefined, { select: (l) => l.find((s) => s.id === sessionId)?.status })).data;
  useEffect(() => {
    if (!listStatus || listStatus === "idle" || listStatus === "streaming") return;
    utils.cache.setQueryData(utils.trpc.sessions.list.queryKey(undefined), (prev) => prev?.map((s) => (s.id === sessionId ? { ...s, status: "idle" } : s)));
    markViewed.mutate({ id: sessionId });
  }, [sessionId, listStatus]); // eslint-disable-line react-hooks/exhaustive-deps

  const initialMessages = useParsedMessages(sessionQuery.data?.messagesJson);

  // One failed refetch at run end must not leave "Running": retry with a growing wait until the session leaves "streaming".
  const unmounted = useRef(false);
  useEffect(() => {
    // Strict Mode remounts effects with the same ref. Re-enable the end-of-run refresh.
    unmounted.current = false;
    return () => { unmounted.current = true; };
  }, []);
  const refetchUntilSettled = useMemo(() => singleFlight(async () => {
    for (let attempt = 0; attempt < SETTLE_ATTEMPTS && !unmounted.current; attempt++) {
      if (attempt && (await utils.client.sessions.state.query({ id: sessionId }).catch(() => null))?.status === "streaming") {
        await new Promise((resolve) => setTimeout(resolve, Math.min(500 * 2 ** attempt, 8000)));
        continue;
      }
      const { data } = await sessionQuery.refetch();
      if (data && data.status !== "streaming") return;
      await new Promise((resolve) => setTimeout(resolve, Math.min(500 * 2 ** attempt, 8000)));
    }
  }), [sessionQuery.refetch]); // eslint-disable-line react-hooks/exhaustive-deps
  useOnResume(() => {
    if (sessionQuery.data?.status !== "streaming") return;
    void utils.client.sessions.state.query({ id: sessionId }).then(state => {
      if (state?.status !== "streaming") void refetchUntilSettled();
    }).catch(() => {});
  });

  // Separate from sessions.get so refreshing cost after a stream never unmounts the chat.
  const costQuery = useQuery(trpc.sessions.getCost.queryOptions({ id: sessionId }, { enabled: !isNew || !!listStatus }));
  const costBreakdown = useMemo(() => {
    const d = costQuery.data;
    if (!d?.agents?.length) return null;
    const updatedAt = sessionQuery.data?.updatedAt;
    return computeCostBreakdown(d.agents, updatedAt ? updatedAt * 1000 : undefined);
  }, [costQuery.data, sessionQuery.data?.updatedAt]);
  const hasCost = !!costBreakdown && (costBreakdown.totalInput > 0 || costBreakdown.totalOutput > 0);
  const cost = hasCost ? <CostDisplay breakdown={costBreakdown} timings={costQuery.data?.timings} /> : null;
  const costText = hasCost ? costLabel(costBreakdown) : undefined;
  const scope = useEffectiveScope(activeProvider);
  const sources = <SourcesToggle activeProvider={activeProvider} onToggle={setActiveProvider} />;

  let body: React.ReactNode;
  if (sessionQuery.isLoading) {
    body = (
      <div role="status" aria-label="Loading investigation" className="flex h-full items-center justify-center">
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      </div>
    );
  } else if (sessionQuery.isError && !sessionQuery.data) {
    body = <SessionLoadError onRetry={() => void sessionQuery.refetch()} />;
  } else if (sessionQuery.data?.kind === SESSION_KIND.IMPORTED) {
    body = (
      <ImportedView
        key={sessionId}
        sessionId={sessionId}
        sessionTitle={sessionQuery.data.title}
        initialMessages={initialMessages ?? []}
        onDelete={deleteSession}
      />
    );
  } else {
    body = (
      <DebugChat
        key={sessionId}
        chatId={sessionId}
        initialMessages={initialMessages}
        historyOffset={sessionQuery.data?.offset}
        onLiveComplete={sessionQuery.data?.status === "streaming" ? () => void refetchUntilSettled() : undefined}
        sources={sources}
        cost={cost}
        costText={costText}
        activeProvider={scope}
        sessionTitle={sessionQuery.data?.title}
        sessionKind={sessionQuery.data?.kind}
        summary={sessionQuery.data?.summary}
        summaryUpTo={sessionQuery.data?.summaryUpTo}
        summaryCreatedAt={sessionQuery.data?.summaryCreatedAt}
        onDelete={deleteSession}
      />
    );
  }

  return <div className="relative h-full">{body}</div>;
}

interface ImportedViewProps {
  sessionId: string;
  sessionTitle: string;
  initialMessages: UIMessage[];
  onDelete: () => void;
}

function ImportedView({ sessionId, sessionTitle, initialMessages, onDelete }: ImportedViewProps) {
  const first = initialMessages[0] as (UIMessage & { metadata?: { sourceTitle?: string; sourceCreatedAt?: number } }) | undefined;
  const sourceTitle = first?.metadata?.sourceTitle ?? sessionTitle;
  const sourceCreatedAt = first?.metadata?.sourceCreatedAt;
  const date = sourceCreatedAt ? new Date(sourceCreatedAt * 1000).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "";

  return (
    <ChatCore
      chatId={sessionId}
      apiEndpoint="/api/chat"
      initialMessages={initialMessages}
      readOnly
      readOnlyNotice={
        <p className="rounded-xl border bg-card px-4 py-3 text-center text-[13px]/[18px] text-muted-foreground">
          Imported session{date ? ` of ${date}` : ""}. Read-only.
        </p>
      }
      scrollHeader={
        <SessionHeader
          chatId={sessionId}
          title={sourceTitle}
          meta={["Imported"]}
          readOnly
          onCopyText={() => copyText(transcriptOf(sourceTitle, initialMessages), "Copied as text")}
          onDelete={onDelete}
        />
      }
    />
  );
}

interface DebugChatProps {
  historyOffset?: number;
  onLiveComplete?: () => void;
  chatId: string;
  initialMessages?: UIMessage[];
  sources: React.ReactNode;
  cost: React.ReactNode;
  costText?: string;
  activeProvider: string | null;
  sessionTitle?: string;
  sessionKind?: string | null;
  summary?: string | null;
  summaryUpTo?: number | null;
  summaryCreatedAt?: number | null;
  onDelete: () => void;
}

function DebugChat({ historyOffset, onLiveComplete, chatId, initialMessages, sources, cost, costText, activeProvider, sessionTitle, sessionKind, summary, summaryUpTo, summaryCreatedAt, onDelete }: DebugChatProps) {
  const trpc = useTRPC();
  const [initialInput] = useState(startupDraft.value);
  useEffect(() => { startupDraft.value = ""; }, []);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editText, setEditText] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<number | null>(null);
  const [sending, setIsStreaming] = useState(false);
  const isStreaming = sending || !!onLiveComplete;
  const [hasMessages, setHasMessages] = useState(!!initialMessages?.length);
  useEffect(() => {
    if (!initialMessages) return;
    setHasMessages(!!initialMessages.length);
    setHasBoundary(hasCompactBoundary(initialMessages));
  }, [initialMessages]);
  // Compaction needs a boundary to pick; without one, selection mode would be a dead end.
  const [hasBoundary, setHasBoundary] = useState(() => hasCompactBoundary(initialMessages ?? []));
  const [showOriginals, setShowOriginals] = useState(false);
  // Compacting is two steps: the header's Compact enters selection mode, then the user picks the boundary.
  const [selectingCompact, setSelectingCompact] = useState(false);
  // `upTo` ends the hidden range (exclusive); `count` can exceed it since a kept analysis boundary is summarized too.
  const [compacting, setCompacting] = useState<{ upTo: number; count: number } | null>(null);
  const isCompacting = compacting !== null;
  const coreRef = useRef<ChatCoreRef>(null);
  // The edited message's attachments, taken when the edit starts and sent again with the new text.
  const editFiles = useRef<FileUIPart[]>([]);
  const utils = useRpc();

  // A run the server starts here (follow-up timer, API) flips the page to the live stream view.
  const listStatus = useQuery(trpc.sessions.list.queryOptions(undefined, { select: (l) => l.find((s) => s.id === chatId)?.status })).data;
  // A run the server no longer has can leave the local stream open (the POST connection was lost): adopt the saved messages.
  // Used when the list says the run ended and when the app resumes.
  const reconcile = () => {
    utils.cache.fetchQuery(utils.trpc.sessions.get.queryOptions({ id: chatId, latest: true }, { staleTime: 0 }))
      .then((session) => {
        if (session && session.status !== "streaming") coreRef.current?.adoptSaved(parseMessages(session.messagesJson), session.offset);
      })
      .catch(() => {});
  };
  const truncateMessages = useMutation(trpc.sessions.truncateMessages.mutationOptions());
  const prevListStatus = useRef(listStatus);
  useEffect(() => {
    const started = listStatus === "streaming" && prevListStatus.current !== "streaming";
    const ended = listStatus !== "streaming" && prevListStatus.current === "streaming";
    prevListStatus.current = listStatus;
    if (started && !isStreaming && !coreRef.current?.streaming) utils.cache.fetchQuery(utils.trpc.sessions.get.queryOptions({ id: chatId, latest: true }, { staleTime: 0 })).catch(() => {});
    if (ended && onLiveComplete) onLiveComplete();
    else if (ended && coreRef.current?.streaming) reconcile();
  }, [listStatus]); // eslint-disable-line react-hooks/exhaustive-deps
  // The app was suspended or the server connection came back: a run may have started or ended meanwhile.
  // A run the server still has swaps this view for the live stream; one it lost ends the local stream, which can hang open.
  useOnResume(() => {
    if (!hasMessages || onLiveComplete || truncateMessages.isPending) return;
    const saved = utils.cache.getQueryData(utils.trpc.sessions.get.queryKey({ id: chatId, latest: true }));
    void utils.client.sessions.state.query({ id: chatId }).then((state) => {
      if (coreRef.current?.streaming ? state?.status !== "streaming" : state?.revision !== saved?.revision || state?.status === "streaming") reconcile();
    }).catch(() => {});
  }, chatId);
  const compactMutation = useMutation(trpc.sessions.compact.mutationOptions());
  const updateSummaryMutation = useMutation(trpc.sessions.updateSummary.mutationOptions());
  const clearSummaryMutation = useMutation(trpc.sessions.clearSummary.mutationOptions());

  // Drop the summary from the cache (mirrors a server-side clear, e.g. a truncation into the summarized prefix).
  const clearSummaryCache = () => {
    utils.cache.setQueryData(utils.trpc.sessions.get.queryKey({ id: chatId, latest: true }), (prev) => (prev ? { ...prev, summary: null, summaryUpTo: null, summaryCreatedAt: null } : prev));
    setShowOriginals(false);
  };

  // Truncate the persisted history in lockstep with the client list; the server says whether the summary was invalidated.
  const truncateTo = async (keepCount: number) => {
    const res = await truncateMessages.mutateAsync({ id: chatId, keepCount });
    if (res.summaryCleared) clearSummaryCache();
  };

  const listedTitle = useQuery(trpc.sessions.list.queryOptions(undefined, { select: (l) => l.find((s) => s.id === chatId)?.title })).data;
  const liveTitle = listedTitle ?? sessionTitle;
  const headerTitle = liveTitle === DEFAULT_SESSION_TITLE ? undefined : liveTitle;

  const handlePostMortem = () => {
    if (!coreRef.current) return;
    coreRef.current.scrollToBottom({ animation: "instant" });
    coreRef.current.sendMessage({ text: POST_MORTEM_PROMPT });
  };

  // A failed first send has no saved row yet, so there is nothing to trim before Retry.
  const retryTruncate = async (keepCount: number) => {
    try {
      await truncateTo(keepCount);
    } catch (err) {
      if ((err as { data?: { code?: string } }).data?.code !== "NOT_FOUND") throw err;
    }
  };

  const handleDeleteConfirm = async () => {
    if (deleteTarget === null || !coreRef.current) return;
    const full = await coreRef.current.completeHistory();
    if (!full) return;
    try {
      await truncateTo(deleteTarget);
    } catch (err) {
      toast.error("Couldn't delete the messages", { description: err instanceof Error ? err.message : undefined });
      return;
    }
    const kept = full.slice(0, deleteTarget);
    coreRef.current.setMessages(kept);
    setHasBoundary(hasCompactBoundary(kept));
    setDeleteTarget(null);
  };

  const handleStartEdit = (index: number) => {
    const msg = coreRef.current?.messages[index];
    const text = msg ? textOf(msg) : "";
    if (!text || !msg) return;
    editFiles.current = msg.parts.filter((p): p is FileUIPart => p.type === "file");
    setEditingIndex(index);
    setEditText(text);
  };

  const handleEditSubmit = async (text: string) => {
    if (editingIndex === null || !text.trim() || !coreRef.current || isCompacting) return;
    const trimmed = text.trim();
    const full = await coreRef.current.completeHistory();
    if (!full) return;
    try {
      editFiles.current = await resolveFiles(utils, chatId, editFiles.current);
      await truncateTo(editingIndex);
    } catch (err) {
      toast.error("Couldn't edit the message", { description: err instanceof Error ? err.message : undefined });
      return;
    }
    coreRef.current.setMessages(full.slice(0, editingIndex));
    setEditingIndex(null);
    coreRef.current.scrollToBottom({ animation: "instant" });
    coreRef.current.sendMessage({ text: trimmed, files: editFiles.current });
  };

  const handleCompact = async (index: number) => {
    const upTo = compactionUpTo(coreRef.current?.messages ?? [], index);
    if (upTo === null) {
      toast.error("There are no messages to summarize before the analysis");
      return;
    }
    setSelectingCompact(false);
    setEditingIndex(null); // an open edit form must not truncate or send mid-compaction
    // An existing summary with an earlier boundary already covers its prefix; only the delta is summarized.
    const prior = summary && summaryUpTo != null && summaryUpTo < upTo ? summaryUpTo : 0;
    setCompacting({ upTo, count: index + 1 - prior });
    try {
      const result = await compactMutation.mutateAsync({ id: chatId, upToIndex: index });
      if (utils.cache.getQueryData(utils.trpc.sessions.get.queryKey({ id: chatId, latest: true }))) {
        utils.cache.setQueryData(utils.trpc.sessions.get.queryKey({ id: chatId, latest: true }), (prev) => (prev ? { ...prev, ...result } : prev));
      } else {
        // New chat: the query is disabled and uncached, so invalidate() would not refetch.
        await utils.cache.fetchQuery(utils.trpc.sessions.get.queryOptions({ id: chatId, latest: true }, { staleTime: 0 })).catch(() => {});
      }
      setShowOriginals(false);
    } catch (err) {
      toast.error("Couldn't summarize the conversation", { description: err instanceof Error ? err.message : undefined });
      // The server may still have committed (e.g. the response was lost), so re-sync.
      utils.cache.fetchQuery(utils.trpc.sessions.get.queryOptions({ id: chatId, latest: true }, { staleTime: 0 })).catch(() => {});
    } finally {
      setCompacting(null);
    }
  };

  const handleSummarySave = async (text: string) => {
    if (isCompacting) throw new Error("A summary is being generated");
    await updateSummaryMutation.mutateAsync({ id: chatId, summary: text });
    utils.cache.setQueryData(utils.trpc.sessions.get.queryKey({ id: chatId, latest: true }), (prev) => (prev ? { ...prev, summary: text } : prev));
  };

  const handleSummaryDelete = () => {
    clearSummaryMutation.mutate(
      { id: chatId },
      {
        onSuccess: () => clearSummaryCache(),
        onError: (err) => toast.error("Couldn't delete the summary", { description: err.message }),
      },
    );
  };

  useEffect(() => {
    if (!selectingCompact) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSelectingCompact(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [selectingCompact]);

  // Stable refs so renderMessage isn't re-created during streaming.
  const handleStartEditRef = useRef(handleStartEdit);
  handleStartEditRef.current = handleStartEdit;
  const handleCompactRef = useRef(handleCompact);
  handleCompactRef.current = handleCompact;
  const handleEditSubmitRef = useRef(handleEditSubmit);
  handleEditSubmitRef.current = handleEditSubmit;

  const renderMessage = useCallback(
    (msg: UIMessage, index: number, view: RenderView) => {
      // Edit and delete are hidden during streaming, editing and compaction: a truncate racing those would corrupt indices.
      // The row itself stays, hidden while the reply streams, so it does not shift the reply when it appears.
      const idle = !isStreaming && editingIndex === null && !selectingCompact && compacting === null;
      let footer: React.ReactNode = null;
      if (selectingCompact && compacting === null && canCompactAt(msg, index)) {
        footer = (
          <Button variant="outline" size="xs" onClick={() => handleCompactRef.current(index)}>
            Summarize up to here
          </Button>
        );
      }
      return view({
        showActions: editingIndex === null && !selectingCompact && compacting === null,
        actions: idle && (
          <>
            {msg.role === "user" && <MessageActionButton icon={<Pencil />} label="Edit" onClick={() => handleStartEditRef.current(index)} />}
            <MessageActionButton icon={<Trash2 />} label="Delete from here" onClick={() => setDeleteTarget(index)} />
          </>
        ),
        body:
          editingIndex === index ? (
            <EditMessageForm initialText={editText} onSave={(text) => handleEditSubmitRef.current(text)} onCancel={() => setEditingIndex(null)} />
          ) : undefined,
        // Messages the running summary will hide fade out.
        dimmed: compacting !== null && index < compacting.upTo,
        footer,
      });
    },
    // editText omitted: it only changes in the same batch as editingIndex.
    [isStreaming, editingIndex, compacting, selectingCompact], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const header = (
    <SessionHeader
      chatId={chatId}
      title={headerTitle}
      meta={sessionMeta(sessionKind, initialMessages ?? [])}
      cost={costText}
      streaming={isStreaming}
      postMortemDisabled={!!onLiveComplete}
      // Post-mortem sends directly, bypassing the disabled composer, so it is blocked mid-compaction too.
      busy={isStreaming || isCompacting}
      onPostMortem={handlePostMortem}
      onCompact={hasBoundary ? () => setSelectingCompact(true) : undefined}
      onCopyText={async () => {
        const messages = await coreRef.current?.completeHistory();
        if (messages) await copyText(transcriptOf(liveTitle ?? "", messages), "Copied as text");
      }}
      onDelete={onDelete}
      onTitleClick={() => coreRef.current?.scrollToTop({ animation: "smooth" })}
    >
      {selectingCompact && (
        <CompactBanner action={<Button variant="ghost" size="sm" onClick={() => setSelectingCompact(false)}>Cancel</Button>}>
          <p className="flex-1">Pick a reply. It and everything above it get summarized. Analyses are kept.</p>
        </CompactBanner>
      )}
      {compacting !== null && (
        <CompactBanner>
          <Loader2 className="size-4 shrink-0 animate-spin text-primary" aria-hidden="true" />
          <p className="flex-1">
            Summarizing {compacting.count} {compacting.count === 1 ? "message" : "messages"}. The chat is paused until it finishes.
          </p>
        </CompactBanner>
      )}
    </SessionHeader>
  );

  return (
    <>
      <ChatCore
        ref={coreRef}
        initialInput={initialInput}
        onLiveComplete={onLiveComplete}
        historyOffset={historyOffset}
        chatId={chatId}
        apiEndpoint="/api/chat"
        placeholder={hasMessages ? "Ask a follow-up" : "Describe the problem, paste an error, or drop a screenshot"}
        initialMessages={initialMessages}
        scrollHeader={header}
        emptyState={(composer) => <NewInvestigation composer={composer} />}
        beforeMessages={
          summary ? (
            <SessionSummaryBlock
              // Remount per compaction so a stale open editor draft can't clobber the merged summary.
              key={summaryCreatedAt ?? 0}
              summary={summary}
              summarizedCount={summaryUpTo}
              createdAt={summaryCreatedAt}
              showOriginals={showOriginals}
              onToggleOriginals={() => setShowOriginals((s) => !s)}
              onSave={handleSummarySave}
              onDelete={handleSummaryDelete}
              readOnly={isCompacting}
            />
          ) : undefined
        }
        collapseCount={summary && !showOriginals && summaryUpTo ? summaryUpTo : undefined}
        analysisOnlyIndex={summary && !showOriginals && summaryUpTo ? summaryUpTo : undefined}
        inputDisabled={isCompacting}
        onRetryTruncate={retryTruncate}
        onStatusChange={(status, msgs) => {
          const loading = status === "submitted" || status === "streaming";
          setIsStreaming(loading);
          if (loading) {
            setSelectingCompact(false);
          }
          if (msgs.length > 0) setHasMessages(true);
          setHasBoundary(hasCompactBoundary(msgs));
          if (status === "submitted") {
            utils.cache.setQueryData(utils.trpc.sessions.list.queryKey(undefined), (prev) => {
              if (!prev || prev.some((s) => s.id === chatId)) return prev;
              return [{ id: chatId, title: DEFAULT_SESSION_TITLE, status: "streaming", kind: null, activeAt: Math.floor(Date.now() / 1000), titlePending: true, timer: null }, ...prev];
            });
          }
        }}
        extraBody={activeProvider ? { activeProvider } : undefined}
        sources={sources}
        cost={cost}
        renderMessage={renderMessage}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        title="Delete from here?"
        description="This message and everything after it are removed. This cannot be undone."
        actionLabel="Delete"
        onConfirm={handleDeleteConfirm}
      />
    </>
  );
}

/** An assistant message can be a compaction boundary, except an analysis at index 0, which has nothing earlier to summarize. */
function canCompactAt(msg: UIMessage, index: number): boolean {
  return msg.role === "assistant" && (!isAnalysisMessage(msg) || index >= 1);
}

function hasCompactBoundary(msgs: UIMessage[]): boolean {
  return msgs.some(canCompactAt);
}
