import { useQuery, useQueries, useMutation } from "@tanstack/react-query";
import { heldQueues, saveDraft } from "./drafts";
import { useMemo, useRef, useState, useEffect, useCallback } from "react";
import { toast } from "sonner";
import { useTRPC, useRpc } from "./trpc";
import { AVAILABLE_MODELS } from "./models";
import { WEB_CONFIG } from "./config";
import { IS_IOS } from "./platform";
import { useOnResume } from "./resume";

const lastRow = (content: HTMLElement) => content.querySelector<HTMLElement>("[data-last-row]");

/**
 * Chat scroll that follows content growth; any upward scroll pauses it until the bottom is reached again. A new
 * `mountKey` re-attaches to a swapped container. An anchor holds an element's top under the header while content
 * loads and grows: the last message when a chat opens (its summary when it has one), the summary when it appears in a followed reply. The reader's
 * own input releases it.
 */
export function useChatScroll(mountKey?: unknown) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const shouldAutoScroll = useRef(true);
  const anchor = useRef<(() => Element | null | undefined) | null>(null);
  // Rows whose summary was already seen, by position: a remounted row is not a new answer.
  const seenSummaries = useRef(new WeakSet<Element>());
  const [isAtBottom, setIsAtBottom] = useState(true);

  const scrollToBottom = useCallback((opts?: { animation?: "instant" | "smooth" }) => {
    const el = scrollRef.current;
    if (!el) return;
    shouldAutoScroll.current = true;
    anchor.current = null;
    el.scrollTo({ top: el.scrollHeight, behavior: opts?.animation === "smooth" ? "smooth" : "instant" });
  }, []);

  const scrollToTop = useCallback((opts?: { animation?: "instant" | "smooth" }) => {
    const el = scrollRef.current;
    if (!el) return;
    shouldAutoScroll.current = false;
    anchor.current = null;
    el.scrollTo({ top: 0, behavior: opts?.animation === "smooth" ? "smooth" : "instant" });
  }, []);

  const holdAnchor = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller || !anchor.current) return;
    const target = anchor.current();
    // A target that left the thread ends the hold, so the view follows the bottom again.
    if (!target) anchor.current = null;
    else scrollUnderHeader(scroller, target, "instant");
  }, []);

  const scrollToLastMessage = useCallback(() => {
    shouldAutoScroll.current = false;
    anchor.current = () => {
      const last = contentRef.current && lastRow(contentRef.current);
      return last?.querySelector("[data-summary]") ?? last;
    };
    holdAnchor();
  }, [holdAnchor]);

  // Track isAtBottom and re-enable auto-scroll when user scrolls back down
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let lastTop = el.scrollTop;
    let lastHeight = el.scrollHeight;
    // Distance is clamped at 0 so iOS bounce does not count. A resize (keyboard, toolbar) clamps scrollTop down
    // without moving the view away from the bottom, so only a growing distance means the user scrolled up.
    const gap = (top: number) => Math.max(0, el.scrollHeight - top - el.clientHeight);
    let lastGap = gap(lastTop);
    const onScroll = () => {
      const top = el.scrollTop;
      const height = el.scrollHeight;
      const distance = gap(top);
      const atBottom = distance < 50;
      setIsAtBottom(atBottom);
      if (top >= 0 && !anchor.current) {
        if (top < lastTop && distance > lastGap && height >= lastHeight) shouldAutoScroll.current = false;
        else if (atBottom) shouldAutoScroll.current = true;
      }
      lastTop = top;
      lastHeight = height;
      lastGap = distance;
    };
    const release = () => { anchor.current = null; };
    // pointerdown and touchstart, not touchmove: charts stop touchmove propagation, and a scrollbar drag sends no wheel event.
    // The document, not the scroller, hears them: the summary tabs sit outside the scroller.
    const inputs = ["wheel", "pointerdown", "touchstart", "keydown"];
    el.addEventListener("scroll", onScroll, { passive: true });
    for (const type of inputs) document.addEventListener(type, release, { passive: true, capture: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      for (const type of inputs) document.removeEventListener(type, release, { capture: true });
    };
  }, [mountKey]);

  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const last = lastRow(el);
      const fresh = last && !seenSummaries.current.has(last) && last.querySelector("[data-summary]");
      if (fresh) seenSummaries.current.add(last);
      if (fresh && shouldAutoScroll.current && !anchor.current) {
        shouldAutoScroll.current = false;
        anchor.current = () => fresh.isConnected ? fresh : null;
      }
      if (anchor.current) holdAnchor();
      else if (shouldAutoScroll.current) scrollToBottom();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [scrollToBottom, holdAnchor, mountKey]);

  return { scrollRef, contentRef, isAtBottom, scrollToBottom, scrollToTop, scrollToLastMessage };
}

/** Scrolls so `target` sits 12 px under the scroller's sticky page header. */
export function scrollUnderHeader(scroller: HTMLElement, target: Element, behavior: ScrollBehavior) {
  const header = scroller.querySelector("[data-page-header]")?.getBoundingClientRect().height ?? 0;
  const top = Math.max(0, scroller.scrollTop + target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - header - 12);
  if (Math.abs(scroller.scrollTop - top) > 1) scroller.scrollTo({ top, behavior });
}

/** Measure container size via ResizeObserver */
export function useContainerSize() {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      // 0 width = hidden (display:none); keep the last size so nothing re-renders.
      if (!rect || rect.width <= 0) return;
      const width = Math.round(rect.width);
      const height = Math.round(rect.height);
      setSize((p) => (p.width === width && p.height === height ? p : { width, height }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return { ref, size };
}

/** Poll a tRPC query by invalidating at a fixed interval. */
export function usePolling(
  invalidate: () => void,
  intervalMs: number,
  enabled: boolean,
  immediate = true,
) {
  const callbackRef = useRef(invalidate);
  callbackRef.current = invalidate;

  useEffect(() => {
    if (!enabled) return;
    if (immediate) callbackRef.current();
    const id = setInterval(() => {
      if (document.visibilityState === "visible") callbackRef.current();
    }, intervalMs);
    const onVisible = () => {
      if (document.visibilityState === "visible") callbackRef.current();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [enabled, intervalMs, immediate]);
}

/** Deletes a session and refreshes every list that can show it; `noun` names it in the toasts. */
export function useDeleteSession({ noun = "investigation", onDeleted }: { noun?: string; onDeleted?: (id: string) => void } = {}) {
  const trpc = useTRPC();
  const utils = useRpc();
  const mutation = useMutation(trpc.sessions.delete.mutationOptions({
    onSuccess: (_, { id }) => {
      saveDraft(id);
      heldQueues.delete(id);
      utils.cache.invalidateQueries(utils.trpc.sessions.list.queryFilter());
      utils.cache.invalidateQueries(utils.trpc.monitors.triggers.queryFilter());
      utils.cache.invalidateQueries(utils.trpc.monitors.list.queryFilter());
      utils.cache.invalidateQueries(utils.trpc.monitors.builderChats.queryFilter());
      toast(`${noun.charAt(0).toUpperCase()}${noun.slice(1)} deleted`);
      onDeleted?.(id);
    },
    onError: (err) => toast.error(`Couldn't delete the ${noun}`, { description: err.data?.code === "CONFLICT" ? err.message : undefined }),
  }));
  return (id: string) => mutation.mutate({ id });
}

/** Moves to a path without a reload; `replace` swaps the current history entry. */
export function navigate(path: string, replace = false) {
  if (replace) window.history.replaceState(null, "", path);
  else window.history.pushState(null, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

/** Opens the Settings page without a reload. */
export function openSettings() {
  navigate("/settings");
}

/** Escape calls `onStop` while `active`, unless an open dialog or menu took the key. */
export function useEscapeToStop(active: boolean, onStop: () => void) {
  const onStopRef = useRef(onStop);
  onStopRef.current = onStop;
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector("[role=dialog],[role=alertdialog],[role=menu]")) return;
      onStopRef.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [active]);
}

/** Polled gcloud auth status, shared by the GCP project picker and the Vertex card. */
export function useGcpAuthStatus() {
  const trpc = useTRPC();
  return useQuery(trpc.provider.gcpAuthStatus.queryOptions(undefined, {
    refetchInterval: WEB_CONFIG.gcpAuthPollMs,
    // The iOS app has no gcloud credentials to read.
    enabled: !IS_IOS,
  }));
}

/** Refreshes everything a provider config change touches. */
export function useInvalidateProviders() {
  const utils = useRpc();
  return (_?: unknown, input?: string | { type: string }) => {
    const type = typeof input === "string" ? input : input?.type;
    utils.cache.invalidateQueries(utils.trpc.provider.list.queryFilter());
    utils.cache.invalidateQueries(utils.trpc.provider.getConfigs.queryFilter());
    if (type) utils.cache.invalidateQueries(utils.trpc.provider.ping.queryFilter({ type }));
  };
}

/** GCP projects as select options; `enabled` defers the fetch until a picker opens. */
export function useGcpProjectOptions(enabled = true) {
  const trpc = useTRPC();
  const { data, isLoading } = useQuery(trpc.provider.listGcpProjects.queryOptions(undefined, {
    staleTime: WEB_CONFIG.gcpProjectsStaleTimeMs,
    enabled,
  }));
  const options = useMemo(
    () =>
      (data ?? []).map((p) => ({
        value: p.projectId,
        label: p.name ? `${p.name} (${p.projectId})` : p.projectId,
        displayLabel: p.name || p.projectId,
      })),
    [data],
  );
  return { options, isLoading };
}

/** Returns the set of LLM provider names that are configured (API key, or Vertex project). */
export function useConfiguredProviders(): Set<string> {
  const trpc = useTRPC();
  const { data: anthropicKey } = useQuery(trpc.settings.getApiKey.queryOptions("anthropic"));
  const { data: googleKey } = useQuery(trpc.settings.getApiKey.queryOptions("google"));
  const { data: vertexConfig } = useQuery(trpc.settings.getVertexConfig.queryOptions());
  return useMemo(() => {
    const s = new Set<string>();
    if (anthropicKey) s.add("anthropic");
    if (googleKey) s.add("google");
    if (vertexConfig?.projectId) s.add("google-vertex");
    return s;
  }, [anthropicKey, googleKey, vertexConfig]);
}

/** Models of configured providers plus discovered Vertex models; `isLoading` covers that discovery. */
export function useAvailableModels(): {
  models: Array<{ provider: string; modelId: string }>;
  isLoading: boolean;
} {
  const trpc = useTRPC();
  const configured = useConfiguredProviders();
  const vertexEnabled = configured.has("google-vertex");
  const { data: vertexModels, isLoading: vertexLoading } = useQuery(trpc.provider.listVertexModels.queryOptions(
    undefined,
    { enabled: vertexEnabled },
  ));
  const models = useMemo(() => {
    const staticModels = AVAILABLE_MODELS.filter((m) => configured.has(m.provider));
    const vertex = vertexEnabled
      ? (vertexModels ?? []).map((m) => ({ provider: "google-vertex", modelId: m.modelId }))
      : [];
    const merged = [...staticModels, ...vertex];
    return merged.length > 0 ? merged : [...AVAILABLE_MODELS];
  }, [configured, vertexEnabled, vertexModels]);
  return { models, isLoading: vertexEnabled && vertexLoading };
}

/** File drag-and-drop; a depth counter keeps `dragActive` steady while dragging over children. */
export function useFileDrop(onFiles: (files: FileList) => void, enabled = true) {
  const [dragActive, setDragActive] = useState(false);
  const depth = useRef(0);
  const onFilesRef = useRef(onFiles);
  onFilesRef.current = onFiles;

  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes("Files");
  const dropProps = enabled
    ? {
        onDragEnter: (e: React.DragEvent) => { if (!hasFiles(e)) return; e.preventDefault(); depth.current += 1; setDragActive(true); },
        onDragOver: (e: React.DragEvent) => { if (!hasFiles(e)) return; e.preventDefault(); },
        onDragLeave: () => { depth.current = Math.max(0, depth.current - 1); if (depth.current === 0) setDragActive(false); },
        onDrop: (e: React.DragEvent) => { e.preventDefault(); depth.current = 0; setDragActive(false); if (e.dataTransfer.files?.length) onFilesRef.current(e.dataTransfer.files); },
      }
    : {};

  return { dragActive: enabled && dragActive, dropProps };
}

/** useState backed by localStorage (JSON); falls back to `initial` when storage is unavailable or unreadable. */
export function usePersistedState<T>(key: string, initial: T): [T, (value: T) => void] {
  const [value, setValueRaw] = useState<T>(() => {
    let raw: string | null;
    try { raw = localStorage.getItem(key); } catch { return initial; }
    if (raw === null) return initial;
    try {
      return JSON.parse(raw) as T;
    } catch {
      // Older builds stored plain strings unquoted.
      return typeof initial === "string" ? (raw as T) : initial;
    }
  });
  const setValue = useCallback((next: T) => {
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* storage unavailable */ }
    setValueRaw(next);
  }, [key]);
  return [value, setValue];
}


// Query each configured source independently so one slow probe cannot hide another source.
export function useProviderPings({ fresh = false } = {}) {
  const trpc = useTRPC();
  const configs = useQuery(trpc.provider.getConfigs.queryOptions());
  const utils = useRpc();
  const sources = configs.data?.filter(c => ["newrelic", "posthog", "gcp"].includes(c.type)) ?? [];
  const checks = useQueries({ queries: sources.map(({ type }) => trpc.provider.ping.queryOptions({ type }, {
    staleTime: fresh ? 1000 : 3000,
    refetchOnWindowFocus: true,
    refetchInterval: q => q.state.data?.some(p => !p.ok) ? WEB_CONFIG.providerRetryMs : WEB_CONFIG.providerRecheckMs,
  })) });
  useOnResume(() => checks.forEach(check => void check.refetch({ cancelRefetch: false })));
  const pending = sources.filter((_, i) => checks[i].isPending).map(s => s.type);
  const rows = checks.flatMap(q => q.data ?? []);
  const isError = configs.isError || checks.some(q => q.isError);
  const refetch = async () => {
    if (!configs.data) return configs.refetch();
    await Promise.all(sources.map(async ({ type }) => {
      const result = await utils.client.provider.ping.query({ type, fresh: true }).catch(() => null);
      if (result) utils.cache.setQueryData(utils.trpc.provider.ping.queryKey({ type }), result);
    }));
  };
  return { data: !configs.data || (!rows.length && (pending.length || isError)) ? undefined : rows, pending, isError, refetch };
}
