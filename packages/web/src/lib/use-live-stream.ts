import { replaceEqualDeep } from "@tanstack/react-query";
import { useState, useEffect, useRef } from "react";
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import { WEB_CONFIG } from "./config";
import { batchDeltas, nextEndState, withLiveReply } from "./live-stream";
import { readEventStream } from "./sse";
import { serverFetch } from "./server-fetch";
import { useOnResume } from "./resume";

export function useLiveStream(sessionId: string, initialMessages: UIMessage[] = [], onComplete?: () => void) {
  const [messages, setMessages] = useState<UIMessage[] | null>(null);
  const [phase, setPhase] = useState("");
  const [over, setOver] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const initialMessagesRef = useRef(initialMessages);
  initialMessagesRef.current = initialMessages;
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  const enabled = !!onComplete;

  const wakeRef = useRef<() => void>(() => {});
  useOnResume(() => wakeRef.current());

  useEffect(() => {
    if (!enabled) { setMessages(null); setOver(false); return; }
    setMessages(initialMessagesRef.current);
    setOver(false);
    setReconnecting(false);
    setPhase("");
    let cancelled = false;
    let conn: AbortController | null = null;
    let wakeDelay: (() => void) | null = null;
    let woken = false;
    wakeRef.current = () => { woken = true; conn?.abort(); wakeDelay?.(); };

    const readConnection = (stream: ReadableStream<UIMessageChunk>, isCurrent: () => boolean) => (async () => {
      // A reconnect keeps the decoder and resumes from the last accepted chunk.
      let latest: UIMessage | null = null;
      let flushTimer: ReturnType<typeof setTimeout> | null = null;
      const flush = () => {
        flushTimer = null;
        const msg = latest;
        latest = null;
        if (!cancelled && isCurrent() && msg) {
          const next = withLiveReply(initialMessagesRef.current, msg);
          setMessages(previous => previous ? replaceEqualDeep(previous, next) : next);
        }
      };
      try {
        for await (const msg of readUIMessageStream({ stream })) {
          if (cancelled || !isCurrent()) break;
          latest = msg;
          if (flushTimer === null) flushTimer = setTimeout(flush, WEB_CONFIG.chatThrottleMs);
        }
      } catch { if (!cancelled && isCurrent()) { cursor = ""; conn?.abort(); } }
      if (flushTimer !== null) clearTimeout(flushTimer);
      flush();
    })();

    let cursor = "";
    let generation = 0;
    const decoder = () => {
      const id = ++generation;
      let ctrl!: ReadableStreamDefaultController<UIMessageChunk>;
      const chunks = new ReadableStream<UIMessageChunk>({ start(c) { ctrl = c; } });
      const reading = readConnection(chunks, () => generation === id);
      const batch = batchDeltas((chunk) => ctrl.enqueue(chunk));
      return { batch, close() { batch.flush(); ctrl.close(); return reading; } };
    };
    let reader = decoder();
    (async () => {
      let notified = false;
      while (!cancelled) {
        const controller = new AbortController();
        conn = controller;
        let finished = false;
        let ended = false;
        let opened = false;
        // A half-open connection never errors, so silence aborts it and the loop reconnects.
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        const resetIdle = () => {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(() => controller.abort(), WEB_CONFIG.sseIdleTimeoutMs);
        };
        resetIdle();
        try {
          const res = await serverFetch(`/api/chat/subscribe/${encodeURIComponent(sessionId)}?cursor=${encodeURIComponent(cursor)}`, { headers: { Accept: "text/event-stream" }, cache: "no-store", signal: controller.signal });
          // Only a 404 means the server has no run; any other failure is retried.
          if (res.status === 404) {
            ended = true;
          } else if (res.ok && res.body && res.headers.get("content-type")?.startsWith("text/event-stream")) {
            opened = true;
            setOver(false);
            setReconnecting(false);
            await readEventStream(res.body, (event, data) => {
              resetIdle();
              if (event === "reset") {
                void reader.close();
                reader = decoder();
                cursor = "";
                setPhase("");
                setMessages(initialMessagesRef.current);
              } else if (event === "chunk" || event === "part") {
                const value = JSON.parse(data);
                const part = event === "chunk" ? value.part : value;
                if (part.type === "data-phase") {
                  reader.batch.flush();
                  setPhase(part.data);
                } else reader.batch.push(part);
                cursor = event === "chunk" ? value.cursor : "";
              } else if (event === "done") {
                finished = true;
                controller.abort();
              }
            }, controller.signal);
          } else {
            void res.body?.cancel().catch(() => {});
          }
        } catch { /* network error or abort */ }
        clearTimeout(idleTimer);
        if (cancelled) return;
        reader.batch.flush();
        if (opened && !cursor && !finished) { void reader.close(); reader = decoder(); }
        if (finished || ended) {
          setOver(true);
          // onComplete fires after the last flush so the final content renders first.
          await reader.close();
          cursor = "";
          if (!finished) reader = decoder();
          const end = nextEndState(notified, finished ? "finished" : "ended");
          notified = end.notified;
          if (!cancelled && end.notify) onCompleteRef.current?.();
          // With no run the session is not streaming and the parent unmounts this view; if it still reads streaming,
          // a restart is about to resume the run, so subscribe again.
          if (finished) return;
        }
        if (!ended) setReconnecting(true);
        if (opened) notified = nextEndState(notified, "open").notified;
        if (!woken) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, WEB_CONFIG.sseReconnectMs);
            wakeDelay = () => { clearTimeout(t); resolve(); };
          });
          wakeDelay = null;
        }
        woken = false;
      }
    })();

    return () => {
      cancelled = true;
      wakeRef.current = () => {};
      try { void reader.close(); } catch { /* already closed */ }
      conn?.abort();
      wakeDelay?.();
    };
  }, [sessionId, enabled]); // eslint-disable-line react-hooks/exhaustive-deps

  return { messages: messages ?? initialMessages, over, reconnecting, phase };
}
