import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { SESSION_KIND, SESSION_PREFIX } from "@tracer-sh/shared";
import { IS_IOS } from "./platform";
import { RESUME_EVENT } from "./resume";
import { useTRPC, useRpc } from "./trpc";

type Utils = ReturnType<typeof useRpc>;
type Notice = ReturnType<Utils["client"]["sessions"]["notifications"]["subscribe"]> extends AsyncIterable<infer T> ? T : never;

// One lock owner per origin. Followers queue for takeover, including after a page enters the back/forward cache.
function listen(utils: Utils, receive: (notice: Notice) => void) {
  const key = "tracer:notifications:v1";
  const channel = !IS_IOS && navigator.locks && typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(key) : null;
  const controller = new AbortController();
  let subscription: { unsubscribe(): void } | undefined;
  let current: Notice | undefined;
  const connect = () => {
    subscription = utils.client.sessions.notifications.subscribe(undefined, {
      onData(data) {
        current = data;
        channel?.postMessage(data);
        receive(data);
      },
    });
  };
  if (channel) {
    const token = crypto.randomUUID();
    channel.onmessage = ({ data }) => {
      if (data?.hello) {
        if (current) channel.postMessage({ topic: "ready", id: "", revision: current.revision, to: data.hello });
      } else if (data?.topic && (!data.to || data.to === token)) receive(data);
    };
    channel.postMessage({ hello: token });
    const { signal } = controller;
    void navigator.locks.request(key, { signal }, () => new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
      connect();
    })).catch(() => { if (!signal.aborted) connect(); });
  } else connect();
  return () => {
    subscription?.unsubscribe();
    controller.abort();
    channel?.close();
  };
}

export function useSessionLiveUpdates() {
  const trpc = useTRPC();
  const utils = useRpc();
  // This rides in the initial request batch. Compare with the subscribed revision to close the startup race.
  useQuery(trpc.sessions.revision.queryOptions(undefined, { staleTime: Infinity }));
  useEffect(() => {
    let last: string | undefined;
    let active = true;
    const refresh = () => {
      utils.cache.invalidateQueries(utils.trpc.sessions.list.queryFilter());
      utils.cache.invalidateQueries(utils.trpc.monitors.pathFilter());
      utils.cache.invalidateQueries(utils.trpc.memory.pathFilter());
      utils.cache.invalidateQueries(utils.trpc.provider.getConfigs.queryFilter());
      utils.cache.invalidateQueries(utils.trpc.provider.ping.queryFilter());
      utils.cache.invalidateQueries(utils.trpc.sessions.timer.queryFilter());
      utils.cache.invalidateQueries(utils.trpc.sessions.getCost.queryFilter());
      utils.cache.invalidateQueries({ ...utils.trpc.sessions.get.queryFilter(undefined), refetchType: "none" });
      utils.cache.invalidateQueries(utils.trpc.update.check.queryFilter());
      window.dispatchEvent(new Event(RESUME_EVENT));
    };
    // A step may update usage, title and status together. Fetch each affected resource once per burst.
    const costs = new Set<string>();
    let list = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (costId?: string) => {
      if (costId) costs.add(costId);
      else list = true;
      timer ??= setTimeout(() => {
        timer = undefined;
        for (const id of costs) utils.cache.invalidateQueries(utils.trpc.sessions.getCost.queryFilter({ id }));
        costs.clear();
        if (list) utils.cache.invalidateQueries(utils.trpc.sessions.list.queryFilter());
        list = false;
      }, 32);
    };
    const receive = ({ topic, id, revision }: Notice) => {
      if (topic === "ready") {
        if (!last) {
          void utils.cache.fetchQuery(utils.trpc.sessions.revision.queryOptions(undefined, { staleTime: Infinity })).then((initial) => {
            if (active && revision !== initial) refresh();
          }, () => { if (active) refresh(); });
        } else if (last !== revision) refresh();
        else window.dispatchEvent(new Event(RESUME_EVENT));
      }
      last = revision;
      if (topic === "ready") return;
      if (topic === "reset") return refresh();
      if (topic === "cost") return schedule(id);
      if (topic === "firings") return void utils.cache.invalidateQueries(utils.trpc.monitors.pending.queryFilter());
      if (topic === "monitors") {
        utils.cache.invalidateQueries(utils.trpc.monitors.count.queryFilter());
        utils.cache.invalidateQueries(utils.trpc.monitors.list.queryFilter());
        return;
      }
      if (topic === "timer") utils.cache.invalidateQueries(utils.trpc.sessions.timer.queryFilter({ id }));
      if (topic === "edited") {
        utils.cache.invalidateQueries({ ...utils.trpc.sessions.get.queryFilter({ id }), refetchType: "none" });
        window.dispatchEvent(new CustomEvent("tracer:edited", { detail: id }));
      }
      if (topic === "session" || topic === "title") utils.cache.invalidateQueries({ ...utils.trpc.sessions.get.queryFilter({ id }), refetchType: "none" });
      if (id.startsWith(SESSION_PREFIX.MONITORS)) return void utils.cache.invalidateQueries(utils.trpc.monitors.builderChats.queryFilter());
      const row = utils.cache.getQueryData(utils.trpc.sessions.list.queryKey())?.find((s) => s.id === id);
      if (topic === "viewed" && row) {
        utils.cache.setQueryData(utils.trpc.sessions.list.queryKey(undefined), (list) => list?.map((s) => s.id === id && s.status === "done" ? { ...s, status: "idle" } : s));
      } else schedule();
      if (!row || row.kind === SESSION_KIND.MONITOR) {
        utils.cache.invalidateQueries(utils.trpc.monitors.triggers.queryFilter());
        utils.cache.invalidateQueries(utils.trpc.monitors.list.queryFilter());
      }
    };
    let stop = listen(utils, receive);
    const hide = () => stop();
    const show = (e: PageTransitionEvent) => { if (e.persisted) stop = listen(utils, receive); };
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    return () => {
      active = false;
      clearTimeout(timer);
      stop();
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
    };
  }, [utils]);
}
