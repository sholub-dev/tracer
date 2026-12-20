import { useQuery, useMutation } from "@tanstack/react-query";
import { forwardRef, useRef } from "react";
import { Loader2 } from "lucide-react";
import { useTRPC, useRpc } from "../../lib/trpc";
import { useParsedMessages } from "../../lib/chat-utils";
import { useOnResume } from "../../lib/resume";
import { ChatCore, type ChatCoreRef } from "../chat/ChatCore";
import { SessionLoadError } from "../chat/SessionLoadError";

interface MonitorChatPanelProps {
  sessionId: string;
  initialInput?: string;
}

export const MonitorChatPanel = forwardRef<ChatCoreRef, MonitorChatPanelProps>(function MonitorChatPanel({ sessionId, initialInput }, ref) {
  const trpc = useTRPC();
  const utils = useRpc();
  const sessionQuery = useQuery(trpc.sessions.get.queryOptions({ id: sessionId, latest: true }, { gcTime: 60_000 }));
  const persistedMessages = useParsedMessages(sessionQuery.data?.messagesJson);
  const truncateMessages = useMutation(trpc.sessions.truncateMessages.mutationOptions());
  const ownRun = useRef(false);

  // The app was suspended: the run may have ended or started meanwhile. Skip while this chat streams itself.
  useOnResume(() => {
    if (ownRun.current) return;
    void utils.client.sessions.state.query({ id: sessionId }).then((state) => {
      if (state?.revision !== sessionQuery.data?.revision || state?.status !== sessionQuery.data?.status) void sessionQuery.refetch();
    }).catch(() => {});
  }, sessionId);

  if (sessionQuery.isLoading) {
    return (
      <div role="status" aria-label="Loading" className="flex flex-1 items-center justify-center">
        <Loader2 className="size-4 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (sessionQuery.isError && !sessionQuery.data) {
    return <div className="min-h-0 flex-1"><SessionLoadError onRetry={() => void sessionQuery.refetch()} /></div>;
  }

  return (
    <ChatCore
      ref={ref}
      historyOffset={sessionQuery.data?.offset}
      onLiveComplete={sessionQuery.data?.status === "streaming" ? () => void sessionQuery.refetch() : undefined}
      key={sessionId}
      chatId={sessionId}
      initialMessages={persistedMessages}
      apiEndpoint="/api/monitor-chat"
      placeholder="e.g. Alert me when checkout errors pass 1% for 5 minutes"
      initialInput={initialInput}
      variant="panel"
      emptyHint={
        <p className="font-serif text-lg leading-[1.6] text-pretty">
          Tell me what to watch. I will write the query, test it on the last 24 hours, and show you whether it would fire right now.
        </p>
      }
      className="min-h-0 flex-1"
      onRetryTruncate={async (keepCount) => {
        try {
          await truncateMessages.mutateAsync({ id: sessionId, keepCount });
        } catch (err) {
          // A first send that failed left no saved row to truncate.
          if ((err as { data?: { code?: string } }).data?.code !== "NOT_FOUND") throw err;
        }
      }}
      onStatusChange={(status) => {
        ownRun.current = status === "submitted" || status === "streaming";
        if (status !== "ready") return;
        utils.cache.invalidateQueries(utils.trpc.monitors.builderChats.queryFilter());
        utils.cache.invalidateQueries(utils.trpc.monitors.list.queryFilter());
      }}
    />
  );
});
