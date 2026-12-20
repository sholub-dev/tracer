import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { createTRPCOptionsProxy } from "@trpc/tanstack-react-query";
import { matchQuery, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createTRPCClient, type TRPCClient, httpBatchStreamLink, httpSubscriptionLink, retryLink, splitLink, type TRPCLink } from "@trpc/client";
import superjson from "superjson";
import type { AppRouter } from "@tracer-sh/server/router";
import { startupDraft } from "./lib/startup-draft";
import { TRPCProvider } from "./lib/trpc";
import { WEB_CONFIG } from "./lib/config";
import { App } from "./App";
import "./index.css";

function retainRecent(client: QueryClient, rpc: TRPCClient<AppRouter>) {
  const cache = client.getQueryCache();
  const key = createTRPCOptionsProxy<AppRouter>({ client: rpc, queryClient: client }).sessions.get.queryKey();
  cache.subscribe((event) => {
    if (event.type !== "observerRemoved" && !(event.type === "updated" && ["success", "invalidate"].includes(event.action.type))) return;
    // Pending observers are created during render and subscribed during commit. Never evict one in between.
    if (!matchQuery({ queryKey: key }, event.query)) return;
    const recent = cache.findAll({ queryKey: key, type: "inactive", fetchStatus: "idle" })
      .filter(q => !q.getObserversCount() && q.state.data !== undefined)
      .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt);
    let bytes = 0;
    recent.forEach((query, index) => {
      const data = query.state.data as { messagesJson?: string; status?: string } | null;
      bytes += (data?.messagesJson?.length ?? 0) * 2;
      if (query.state.isInvalidated || (data?.status === "streaming" && event.type === "observerRemoved") || index >= 5 || bytes > 4_000_000) cache.remove(query);
    });
  });
  return client;
}

function Root({ links }: { links?: TRPCLink<AppRouter>[] }) {
  const [trpcClient] = useState(() =>
    createTRPCClient<AppRouter>({
      links: links ?? [
        splitLink({
          condition: (op) => op.type === "subscription",
          // A failed reconnect (e.g. 502 while the server restarts) otherwise ends the subscription for good.
          true: [
            retryLink({ retry: () => true, retryDelayMs: (attempt) => Math.min(1_000 * attempt, WEB_CONFIG.subscriptionRetryMaxMs) }),
            httpSubscriptionLink({ url: "/api/trpc", transformer: superjson }),
          ],
          false: httpBatchStreamLink({ url: "/api/trpc", transformer: superjson, maxItems: WEB_CONFIG.trpcBatchMaxItems }),
        }),
      ],
    }),
  );

  // No focus refetch: it re-runs every active query at once and can swap the chat view mid-stream.
  const [queryClient] = useState(() => retainRecent(new QueryClient({
    defaultOptions: {
      queries: {
        refetchOnWindowFocus: false,
        retry: 1,
        staleTime: WEB_CONFIG.sessionStaleTimeMs,
      },
    },
  }), trpcClient));
  return (
    <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>
        <App />
      </QueryClientProvider>
    </TRPCProvider>
  );
}

const root = createRoot(document.getElementById("root")!);

function render(links?: TRPCLink<AppRouter>[]) {
  root.render(
    <StrictMode>
      <Root links={links} />
    </StrictMode>,
  );
}

// The mode check stays inline so the desktop build drops the iOS runtime entirely.
if (import.meta.env.MODE === "ios") {
  root.render(
    <main className="mx-auto max-w-[712px] px-4 pt-20">
      <h1 className="text-center text-2xl font-semibold tracking-tight">What are you investigating?</h1>
      <p role="status" className="mt-3 text-center text-sm text-muted-foreground">Opening local data…</p>
      <textarea aria-label="Investigation draft" placeholder="Describe the problem" className="mt-8 h-24 w-full resize-none rounded-xl border bg-card p-4"
        onChange={(event) => { startupDraft.value = event.target.value; }} />
    </main>,
  );
  import("./lib/ios-runtime")
    .then((m) => m.startIosRuntime())
    .then(render, (err: unknown) => {
      console.error("Tracer failed to start:", err instanceof Error ? err.stack : String(err));
      void import("./components/layout/StartupError").then(({ StartupError }) =>
        root.render(<StartupError error={err} />));
    });
} else {
  render();
}
