import {
  useState,
  useRef,
  useEffect,
  useMemo,
  useCallback,
  useLayoutEffect,
  useImperativeHandle,
  forwardRef,
  type RefObject,
  type ReactNode,
} from "react";
import { AttachmentSession, resolveFiles, withPreviews } from "../../lib/attachments";
import { replaceEqualDeep } from "@tanstack/react-query";
import { useHistory } from "../../lib/history";
import { useLiveStream } from "../../lib/use-live-stream";
import { useChat, Chat } from "@ai-sdk/react";
import { DefaultChatTransport, type FileUIPart, type UIMessage } from "ai";
import { heldQueues, checkRequestSize, recoverDraft, saveDraft, tooLarge, useDraft } from "../../lib/drafts";
import { MAX_REQUEST_BYTES, CLIENT_TOOL_NAMES, readAskUser } from "@tracer-sh/shared";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { openSettings, useChatScroll, useEscapeToStop, useFileDrop } from "../../lib/hooks";
import { parseMessages, steerChat, stopChat, useCompactedMessages } from "../../lib/chat-utils";
import { isSteered } from "@tracer-sh/shared";
import { appendKept, canSendQueued, lastTurnMessage, splitSteered } from "../../lib/message-queue";
import { anchorOf, placeSteered, withAnchor } from "../../lib/steer-thread";
import { askState, type AskState } from "../../lib/ask-card";
import { useRpc } from "../../lib/trpc";
import { WEB_CONFIG } from "../../lib/config";
import { serverFetch } from "../../lib/server-fetch";
import { IS_IOS } from "../../lib/platform";
import { preloadMarkdown } from "../../lib/markdown";
import { ActivityLine } from "./ChatIndicators";
import { endsAnswered } from "./activity";
import { Composer, STEER_PLACEHOLDER, type Attachment } from "./Composer";
import { QueuedMessages, type QueuedMessage } from "./QueuedMessages";
import { FollowUpTimerBar } from "./FollowUpTimerBar";
import { textOf } from "./MessageView";
import { MessageRow, type RenderView } from "./MessageRow";
import { Transcript } from "./Transcript";

const MAX_ATTACH_BYTES = 10 * 1024 * 1024;

// Empty type allowed: many text files report no MIME type.
const isAttachable = (type: string) =>
  type === "" || type.startsWith("image/") || type.startsWith("text/") || type === "application/pdf" || type === "application/json";


interface ChatCoreProps {
  chatId: string;
  apiEndpoint: string;
  placeholder?: string;
  extraBody?: Record<string, unknown>;
  initialMessages?: UIMessage[];
  historyOffset?: number;
  onLiveComplete?: () => void;
  onStatusChange?: (status: string, messages: UIMessage[]) => void;
  initialInput?: string;
  variant?: "full" | "panel";

  /** Rendered first inside the scroll container (e.g. the sticky session header). */
  scrollHeader?: ReactNode;
  /** Rendered above the message list (e.g. the compaction summary). */
  beforeMessages?: ReactNode;
  /** Hide the first N messages (render-only: state and requests keep the full list). */
  collapseCount?: number;
  /** Render only the analysis section of this message: a kept compaction boundary the summary already covers. */
  analysisOnlyIndex?: number;
  /** Replaces the whole chat while there are no messages; receives the composer to place. */
  emptyState?: (composer: ReactNode) => ReactNode;
  /** Shown in the message list while it is empty; defaults to the placeholder. */
  emptyHint?: ReactNode;
  /** Composer toolbar slots. */
  sources?: ReactNode;
  cost?: ReactNode;
  renderMessage?: (msg: UIMessage, index: number, view: RenderView) => ReactNode;

  /** When true, hide the composer, Continue button, and Retry. */
  readOnly?: boolean;
  /** Replaces the composer when read-only. */
  readOnlyNotice?: ReactNode;
  /** When true, keep the composer visible but block all sending (e.g. while compacting). */
  inputDisabled?: boolean;
  /** Truncates the persisted copy to the kept count before Retry re-sends; without it the no-reply Retry is hidden. */
  onRetryTruncate?: (keepCount: number) => Promise<unknown>;

  className?: string;
}

export interface ChatCoreRef {
  completeHistory: () => Promise<UIMessage[] | null>;
  readonly messages: UIMessage[];
  setMessages: (msgs: UIMessage[]) => void;
  sendMessage: (msg: { text: string; files?: FileUIPart[] }) => void;
  /** Replaces the messages with the saved ones when a streaming response was lost; ignored unless the chat is streaming. */
  adoptSaved: (msgs: UIMessage[], offset: number) => void;
  scrollToBottom: (opts?: { animation?: "instant" | "smooth" }) => void;
  scrollToTop: (opts?: { animation?: "instant" | "smooth" }) => void;
  readonly streaming: boolean;
  stop: () => void;
}

const NETWORK_ERROR = /failed to fetch|load failed|networkerror|network request failed|fetch failed/i;
const MISSING_KEY = /api key not configured/i;

const errorMessage = (message: string) => (NETWORK_ERROR.test(message) ? "Can't reach the Tracer server" : message);

function NoticeRow({ tone = "default", children, action }: { tone?: "default" | "error"; children: ReactNode; action: ReactNode }) {
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={cn(
        "flex items-center gap-3 rounded-lg border px-4 py-2.5 text-sm",
        tone === "error" ? "border-destructive/25 bg-destructive-tint text-destructive" : "bg-card text-ink-2",
      )}
    >
      <span className="min-w-0 flex-1">{children}</span>
      {action}
    </div>
  );
}

export const ChatCore = forwardRef<ChatCoreRef, ChatCoreProps>(function ChatCore(
  {
    chatId,
    apiEndpoint,
    placeholder = "Send a message",
    extraBody,
    initialMessages,
    historyOffset = 0,
    onLiveComplete,
    onStatusChange,
    initialInput = "",
    variant = "full",
    scrollHeader,
    beforeMessages,
    collapseCount = 0,
    analysisOnlyIndex,
    emptyState,
    emptyHint,
    sources,
    cost,
    renderMessage,
    readOnly = false,
    readOnlyNotice,
    inputDisabled = false,
    onRetryTruncate,
    className,
  },
  ref,
) {
  const compact = variant === "panel";
  const rootRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const attachmentInput = useRef<(files: FileList) => void>(() => {});
  // Messages typed during a reply: queued ones go out after it, steered ones are already with the agent.
  const [queue, setQueue] = useState<QueuedMessage[]>(() => (heldQueues.get(chatId) ?? []).map(({ text, files }, id) =>
    ({ id, text, attachments: files.map(file => ({ file, url: null })) })));
  useLayoutEffect(() => {
    if (queue.length) heldQueues.set(chatId, queue.map(item => ({ text: item.text, files: item.attachments.map(a => a.file) })));
    else heldQueues.delete(chatId);
  }, [chatId, queue]);
  const [steered, setSteered] = useState<UIMessage[]>([]);
  const nextQueueId = useRef(queue.length);
  const reconciling = useRef(false);
  const utils = useRpc();
  // Steered messages a step of the agent saw, with the step they landed before, reported by the server during the reply.
  const seenSteerIds = useRef(new Map<string, number>());
  // Set by a stop: the queue then waits for the user instead of sending on its own.
  const queueHeld = useRef(queue.length > 0);
  // Set while a queued message is on its way: the status stays "ready" while its files are read, and the next one must wait.
  const queueSending = useRef(false);

  const { dragActive, dropProps } = useFileDrop((files) => attachmentInput.current(files), !readOnly && !inputDisabled);

  const extraBodyRef = useRef(extraBody);
  extraBodyRef.current = extraBody;

  // Chat instance: stable per mount (the component is keyed externally).
  const pending = useRef<{ text: string; files: File[]; id?: string } | null>(null);
  const rejectSend = () => {
    if (!pending.current) return;
    const id = pending.current.id;
    if (id && chat.messages.at(-1)?.id === id) chat.messages = chat.messages.slice(0, -1);
    recoverDraft(chatId, pending.current);
    pending.current = null;
    queueHeld.current = true;
    queueSending.current = false;
  };
  const [phase, setPhase] = useState("");
  const [chat] = useState(
    () =>
      new Chat({
        id: chatId,
        messages: initialMessages,
        transport: new DefaultChatTransport({
          api: apiEndpoint,
          fetch: async (input, init) => {
            try {
              checkRequestSize(init?.body);
              const response = await serverFetch(input, init);
              if (response.ok) pending.current = null;
              else rejectSend();
              return response;
            } catch (err) {
              rejectSend();
              throw err;
            }
          },
          prepareSendMessagesRequest: async ({ id, messages }) => {
            const message = messages[messages.length - 1];
            if (pending.current) pending.current.id = message.id;
            return { body: { id, message: await withPreviews(message), ...extraBodyRef.current } };
          },
        }),
        onError: rejectSend,
        onData: (part) => {
          if (part.type === "data-phase" && typeof part.data === "string") setPhase(part.data);
          if (part.type === "data-steer-seen") {
            const { ids, anchor } = part.data as { ids: string[]; anchor: number };
            ids.forEach((id) => seenSteerIds.current.set(id, anchor));
            setSteered((prev) => prev.map((m) => (ids.includes(m.id) ? withAnchor(m, anchor) : m)));
          }
        },
      }),
  );

  const { messages: local, setMessages, status: ownStatus, sendMessage, stop, error } = useChat({ chat, throttle: WEB_CONFIG.chatThrottleMs });
  const watching = !!onLiveComplete && ownStatus !== "submitted" && ownStatus !== "streaming";
  const live = useLiveStream(chatId, initialMessages, watching ? onLiveComplete : undefined);
  const wasWatching = useRef(watching);
  const status = watching ? "streaming" : ownStatus;
  const isLoading = status === "submitted" || status === "streaming";
  const previous = useRef(initialMessages);
  const updated = initialMessages && initialMessages !== previous.current && ownStatus === "ready";
  const adopting = !watching && initialMessages && (wasWatching.current || updated);
  const current = watching ? live.messages : adopting ? replaceEqualDeep(wasWatching.current ? live.messages : local, initialMessages) : local;
  const showEmptyState = !!emptyState && current.length === 0 && status !== "submitted";
  const { scrollRef, contentRef, isAtBottom, scrollToBottom, scrollToTop, scrollToLastMessage } = useChatScroll(showEmptyState);
  const offset = useRef(historyOffset);
  if (watching || adopting) offset.current = historyOffset;
  const history = useHistory(chatId, current, offset.current, collapseCount, scrollRef);
  const { messages } = history;
  const replaceHistory = (full: UIMessage[]) => {
    offset.current = 0;
    history.reset(full);
    setMessages(full);
  };
  useLayoutEffect(() => {
    if (adopting) setMessages(current);
    previous.current = initialMessages;
    wasWatching.current = watching;
  }, [adopting, current, watching, initialMessages, setMessages]);
  const sendMessageRef = useRef(sendMessage);
  sendMessageRef.current = sendMessage;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const statusRef = useRef(status);
  statusRef.current = status;

  // An opened chat starts where its last answer begins, not at the bottom of a long reply.
  useLayoutEffect(() => {
    if (messagesRef.current.length > 0) scrollToLastMessage();
  }, [scrollToLastMessage]);

  const { collapse, analysisOnlyMsg } = useCompactedMessages(messages, collapseCount, analysisOnlyIndex);
  const rows = useMemo(
    () => placeSteered(messages.map((m, i) => (i === analysisOnlyIndex && analysisOnlyMsg ? analysisOnlyMsg : m)), steered),
    [messages, steered, analysisOnlyIndex, analysisOnlyMsg],
  );
  const askOf = (msg: UIMessage, index: number): AskState | undefined => {
    const part = msg.role === "assistant" ? msg.parts.findLast((p) => p.type === CLIENT_TOOL_NAMES.ASK_USER) : undefined;
    return part ? askState(messages, index, readAskUser((part as { input?: unknown }).input), isLoading) : undefined;
  };
  const firstRow = Math.max(collapse, history.cursor);

  const steeredRef = useRef(steered);
  steeredRef.current = steered;
  const prevStatus = useRef(status);
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;
  useEffect(() => {
    if (prevStatus.current !== status) {
      if (status === "ready") {
        // Don't steal focus from elsewhere on the page (sidebar, settings, another input).
        const active = document.activeElement;
        if (!IS_IOS && (!active || active === document.body || rootRef.current?.contains(active))) textareaRef.current?.focus();
      }
      if (status === "submitted") { queueHeld.current = false; setPhase(""); }
      queueSending.current = false;
      onStatusChangeRef.current?.(status, isLoading ? messagesRef.current : [...messagesRef.current, ...steeredRef.current]);
    }
    prevStatus.current = status;
  }, [status]); // eslint-disable-line react-hooks/exhaustive-deps

  // `messages.length > collapse` keeps the notice off an interrupted message that is collapsed out of view.
  const lastMessage = lastTurnMessage(messages);
  const lastPart = lastMessage?.parts[lastMessage.parts.length - 1];
  // The server saves the reason a run ended on its last reply; a returning viewer sees it here.
  const savedError = !isLoading && lastMessage?.role === "assistant" ? (lastMessage.metadata as { error?: unknown } | undefined)?.error : undefined;
  const savedErrorText = typeof savedError === "string" ? savedError : null;
  const answered = !!lastMessage && endsAnswered(lastMessage);
  // A question to the person ends the reply on purpose.
  const endsOnAsk = lastPart?.type === CLIENT_TOOL_NAMES.ASK_USER;
  const needsContinue = !isLoading && !error && !savedErrorText && messages.length > collapse && lastMessage?.role === "assistant" && lastPart?.type.startsWith("tool-") && !answered && !endsOnAsk;

  // A failed reply keeps its saved tool work, so the run continues from it instead of starting over.
  const hasPartialReply = lastMessage?.role === "assistant" && lastMessage.parts.some((p) => p.type !== "step-start");
  const streamingIdx = status === "streaming" ? messages.findLastIndex((m) => !isSteered(m)) : -1;
  const canRetry = !watching && !readOnly && !inputDisabled && !isLoading;

  const handleStop = () => {
    queueHeld.current = true;
    void stopChat(chatId);
    stop();
  };
  useEscapeToStop(isLoading, handleStop);
  const stopRef = useRef({ isLoading, handleStop });
  stopRef.current = { isLoading, handleStop };

  // Disabling a focused textarea drops focus to <body>; restore it when the lock releases.
  const prevInputDisabled = useRef(inputDisabled);
  useEffect(() => {
    if (!IS_IOS && prevInputDisabled.current && !inputDisabled) textareaRef.current?.focus();
    prevInputDisabled.current = inputDisabled;
  }, [inputDisabled]);

  const dispatch = (text: string, files: Attachment[]) => {
    if (pending.current) return false;
    const originals = files.map(a => a.file);
    // Reject obviously oversized requests before reading any files into memory.
    if (originals.reduce((n, f) => n + 4 * Math.ceil(f.size / 3), 0) > MAX_REQUEST_BYTES) {
      toast.error(tooLarge);
      queueHeld.current = true;
      queueSending.current = false;
      return false;
    }
    scrollToBottom({ animation: "instant" });
    pending.current = { text, files: originals };
    const dt = originals.length ? new DataTransfer() : undefined;
    originals.forEach(file => dt?.items.add(file));
    void sendMessage({ text: text || "Please analyze the attached file(s).", files: dt?.files })
      .catch(() => { rejectSend(); toast.error("Couldn't prepare this message"); });
    return true;
  };

  const enqueue = (text: string, files: Attachment[]) => {
    setQueue((q) => [...q, { id: nextQueueId.current++, text, attachments: files.map(a => ({ file: a.file, url: null })) }]);
    return true;
  };

  const steer = async (text: string) => {
    // The message stays where the reply ends now until the server reports the step that saw it.
    const reply = lastTurnMessage(messagesRef.current);
    const at = reply?.role === "assistant" ? reply.parts.length : undefined;
    const message: UIMessage = { id: crypto.randomUUID(), role: "user", metadata: { steered: true, at }, parts: [{ type: "text", text }] };
    // The reply may have ended on the way; the message then waits like a queued one.
    // The report of the step can arrive before this answer.
    if (await steerChat(chatId, message)) setSteered((prev) => [...prev, withAnchor(message, seenSteerIds.current.get(message.id))]);
    else enqueue(text, []);
  };

  const removeQueued = (item: QueuedMessage) => {
    setQueue((q) => q.filter((x) => x.id !== item.id));
  };

  const actOnQueued = (item: QueuedMessage) => {
    if (isLoading) void steer(item.text);
    else if (!dispatch(item.text, item.attachments)) return;
    removeQueued(item);
  };

  // The live event can be missed after a reattach, so the saved history decides which steered messages the server kept.
  const reconcileSteered = async (batch: UIMessage[]) => {
    const anchors = new Map<string, number | undefined>(seenSteerIds.current);
    if (batch.some((m) => !anchors.has(m.id))) {
      try {
        const saved = await utils.cache.fetchQuery(utils.trpc.sessions.get.queryOptions({ id: chatId }, { staleTime: 0 }));
        if (saved) parseMessages(saved.messagesJson).forEach((m) => m.role === "user" && anchors.set(m.id, anchorOf(m)));
      } catch { /* the live record stays the only source */ }
    }
    const { kept, late } = splitSteered(batch, new Set(anchors.keys()));
    if (kept.length) setMessages(appendKept(messagesRef.current, kept.map((m) => withAnchor(m, anchors.get(m.id)))));
    // A message the server dropped has no reply yet; it goes first in the queue, which a stop or error holds.
    if (late.length) setQueue((q) => [...late.map((m) => ({ id: nextQueueId.current++, text: textOf(m), attachments: [] })), ...q]);
    setSteered((prev) => prev.filter((m) => !batch.includes(m)));
  };

  // A reply that ended: the steered messages join the thread (the server saved them after the reply), then the next queued message goes out.
  useEffect(() => {
    if (isLoading) return;
    if (steered.length) {
      if (!reconciling.current) {
        reconciling.current = true;
        void reconcileSteered(steered).finally(() => { reconciling.current = false; });
      }
      return;
    }
    if (queueSending.current || !canSendQueued({ status, held: queueHeld.current, queued: queue.length, locked: inputDisabled })) return;
    queueSending.current = true;
    const [next, ...rest] = queue;
    if (dispatch(next.text, next.attachments)) setQueue(rest);
  }); // eslint-disable-line react-hooks/exhaustive-deps

  // A pressed option goes out as the person's next message, like a typed one.
  const handleAsk = useCallback((label: string) => {
    scrollToBottom({ animation: "instant" });
    sendMessageRef.current({ text: label });
  }, [scrollToBottom]);
  // The buttons wait while a typed message is queued or on its way, since that message answers the question.
  const canAnswer = !watching && !readOnly && !inputDisabled && queue.length === 0 && steered.length === 0;

  const handleContinue = useCallback(() => {
    scrollToBottom({ animation: "instant" });
    sendMessageRef.current({ text: "Continue" });
  }, [scrollToBottom]);

  // Retry the last user message: after an error, or when a turn ended with no reply.
  const onRetryTruncateRef = useRef(onRetryTruncate);
  onRetryTruncateRef.current = onRetryTruncate;
  const handleRetry = useCallback(async () => {
    const msgs = await history.complete();
    if (!msgs) return;
    const userIdx = msgs.findLastIndex((m) => m.role === "user" && !isSteered(m));
    const msg = msgs[userIdx];
    const text = msg ? textOf(msg) : "";
    if (!text) return;
    // The failed message may be persisted already; trim it server-side too or the re-send duplicates it.
    let files: FileUIPart[];
    try {
      files = await resolveFiles(utils, chatId, msg.parts.filter((p): p is FileUIPart => p.type === "file"));
      await onRetryTruncateRef.current?.(userIdx);
    } catch {
      toast.error("Couldn't retry. Try again.");
      return;
    }
    replaceHistory(msgs.slice(0, userIdx));
    scrollToBottom({ animation: "instant" });
    sendMessageRef.current({ text, files });
  }, [history, replaceHistory, scrollToBottom, utils, chatId]);

  // Retry stays for an error that Continue cannot get past, such as a prompt that is too long.
  const recoverAction = hasPartialReply ? (
    <div className="flex shrink-0 gap-2">
      <Button variant="outline" size="sm" onClick={handleContinue}>Continue</Button>
      <Button variant="ghost" size="sm" onClick={handleRetry}>Retry</Button>
    </div>
  ) : <Button variant="outline" size="sm" onClick={handleRetry}>Retry</Button>;

  useImperativeHandle(
    ref,
    () => ({
      completeHistory: history.complete,
      get messages() { return messagesRef.current; },
      setMessages: replaceHistory,
      sendMessage: (msg) => sendMessageRef.current(msg),
      scrollToBottom,
      scrollToTop: (opts) => { void history.load(true).then(() => requestAnimationFrame(() => scrollToTop(opts))); },
      adoptSaved: (msgs, start) => {
        // Only a response that is streaming can be lost; a finished or just-sent one keeps its own messages.
        if (statusRef.current !== "streaming") return;
        // The server already settled this run. Abort only the local reader.
        offset.current = start;
        stop();
        setMessages(replaceEqualDeep(messagesRef.current, msgs));
      },
      get streaming() { return stopRef.current.isLoading; },
      stop: () => stopRef.current.handleStop(),
    }),
    [setMessages, scrollToBottom, scrollToTop, history],
  );

  const composer = !readOnly ? (
    <>
    <QueuedMessages items={queue} running={isLoading} onAct={actOnQueued} onRemove={removeQueued} />
    <Draft chatId={chatId} initialInput={initialInput} attachmentInput={attachmentInput} textareaRef={textareaRef} isLoading={isLoading}
      inputDisabled={inputDisabled || watching} handleStop={handleStop} placeholder={placeholder} steer={steer}
      submit={isLoading ? enqueue : dispatch} sources={sources} cost={cost} compact={compact} />
    </>
  ) : null;

  const dropOverlay = dragActive && (
    <div className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center rounded-lg border-2 border-dashed border-primary bg-primary-tint/70">
      <span className="rounded-md bg-card px-4 py-2 text-sm font-medium text-primary shadow-sm">Drop to attach</span>
    </div>
  );

  if (emptyState && showEmptyState) {
    return (
      <div ref={rootRef} className={cn("relative h-full overflow-y-auto", className)} {...dropProps}>
        {dropOverlay}
        {emptyState(composer)}
      </div>
    );
  }

  return (
    <div ref={rootRef} className={cn("relative flex h-full flex-col", className)} {...dropProps}>
      {dropOverlay}
      {history.find}
      <Transcript
        scrollRef={scrollRef}
        contentRef={contentRef}
        isAtBottom={isAtBottom}
        scrollToBottom={scrollToBottom}
        header={scrollHeader}
        compact={compact}
        dock={
          <>
            {isLoading && !(watching && live.over) && <ActivityLine phase={watching ? live.phase : phase} reconnecting={watching && live.reconnecting} message={status === "streaming" ? lastMessage : undefined} />}
            {messages.length > 0 && <FollowUpTimerBar sessionId={chatId} />}
            {composer ?? readOnlyNotice}
          </>
        }
      >
        <AttachmentSession.Provider value={chatId}>
        {beforeMessages}
        {history.marker}
        {messages.length === 0 && status !== "submitted" && (
          emptyHint ?? <p className="py-16 text-center text-sm text-muted-foreground">{placeholder}</p>
        )}
        {rows.map(({ msg, index, key, last }, i) => index < firstRow && index !== history.target ? null : (
          <MessageRow
            key={msg.role === "assistant" && last ? "reply-" + index : key}
            msg={msg}
            msgIndex={index}
            lastRow={i === rows.length - 1}
            isAnimating={last && index === streamingIdx}
            compact={compact}
            // The pieces before a steered message have no actions of their own; a pending steered message has none yet.
            renderMessage={!watching && last && index < messages.length ? renderMessage : undefined}
            piece={!last}
            ask={askOf(msg, index)}
            onAsk={canAnswer ? handleAsk : undefined}
          />
        ))}
        {!watching && !readOnly && !inputDisabled && needsContinue && (
          <NoticeRow action={<Button variant="outline" size="sm" onClick={handleContinue}>Continue</Button>}>
            The reply was interrupted.
          </NoticeRow>
        )}
        {canRetry && !error && onRetryTruncate && lastMessage?.role === "user" && (
          <NoticeRow action={<Button variant="outline" size="sm" onClick={handleRetry}>Retry</Button>}>
            No reply to this message.
          </NoticeRow>
        )}
        {canRetry && (error || savedErrorText) && (
          <NoticeRow
            tone="error"
            action={
              MISSING_KEY.test(error?.message ?? "") ? (
                <div className="flex shrink-0 gap-2">
                  <Button variant="outline" size="sm" onClick={openSettings}>Open Settings</Button>
                  {recoverAction}
                </div>
              ) : recoverAction
            }
          >
            {error ? errorMessage(error.message) : savedErrorText}
          </NoticeRow>
        )}
        </AttachmentSession.Provider>
      </Transcript>
    </div>
  );
});

function Draft({ chatId, initialInput, attachmentInput, textareaRef, isLoading, inputDisabled, handleStop, placeholder, steer, submit, sources, cost, compact }: {
  chatId: string;
  initialInput: string;
  attachmentInput: RefObject<(files: FileList) => void>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  isLoading: boolean;
  inputDisabled: boolean;
  handleStop: () => void;
  placeholder: string;
  steer: (text: string) => void;
  submit: (text: string, files: Attachment[]) => boolean;
  sources?: ReactNode;
  cost?: ReactNode;
  compact: boolean;
}) {
  const draft = useDraft(chatId);
  const [initial, setInitial] = useState(draft ? "" : initialInput);
  const input = draft?.text ?? initial;
  const files = draft?.files;
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  useLayoutEffect(() => {
    const list = (files ?? []).map(file => ({ file, url: file.type.startsWith("image/") ? URL.createObjectURL(file) : null }));
    setAttachments(list);
    return () => { for (const a of list) if (a.url) URL.revokeObjectURL(a.url); };
  }, [files]);
  const setInput = (text: string) => {
    setInitial("");
    saveDraft(chatId, { text, files: files ?? [] });
  };
  const addFiles = useCallback((incoming: FileList | File[]) => {
    const list = Array.from(incoming);
    const ok = list.filter((f) => isAttachable(f.type) && f.size <= MAX_ATTACH_BYTES);
    if (ok.length < list.length) toast.error("Some files were skipped", { description: "Unsupported type or over 10 MB." });
    if (ok.length) saveDraft(chatId, { text: input, files: [...(files ?? []), ...ok] });
  }, [chatId, input, files]);

  const removeAttachment = (idx: number) => saveDraft(chatId, { text: input, files: (files ?? []).filter((_, i) => i !== idx) });

  const canSend = !!input.trim() || attachments.length > 0;
  const canSteer = !!input.trim() && attachments.length === 0;

  useLayoutEffect(() => {
    if (IS_IOS && initialInput) textareaRef.current?.focus();
  }, [initialInput, textareaRef]);
  useLayoutEffect(() => {
    attachmentInput.current = addFiles;
    return () => { attachmentInput.current = () => {}; };
  }, [attachmentInput, addFiles]);
  const handleSubmit = () => {
    if (!canSend || inputDisabled) return;
    if (!submit(input.trim(), attachments)) return;
    setInitial("");
    saveDraft(chatId);
    if (isLoading) return;
    if (IS_IOS) textareaRef.current?.blur();
    else textareaRef.current?.focus();
  };
  const handleSteer = () => {
    if (!canSteer || inputDisabled || !isLoading) return;
    setInput("");
    steer(input.trim());
  };
  return (
    <Composer
      value={input}
      onChange={(value) => { if (!input && value) void preloadMarkdown(); setInput(value); }}
      onSubmit={handleSubmit}
      placeholder={isLoading ? STEER_PLACEHOLDER : placeholder}
      canSend={canSend}
      streaming={isLoading}
      onStop={handleStop}
      onSteer={handleSteer}
      canSteer={canSteer}
      disabled={inputDisabled}
      attachments={attachments}
      onAttach={addFiles}
      onRemoveAttachment={removeAttachment}
      sources={sources}
      cost={cost}
      textareaRef={textareaRef}
      autoFocus={!IS_IOS}
      compact={compact}
    />
  );
}
