import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { UIMessage } from "ai";
import { turnStart } from "@tracer-sh/shared";
import { toast } from "sonner";
import { useRpc } from "./trpc";
import { parseMessages } from "./chat-utils";
import { displayQueryData, stepResults, type ToolPart } from "../components/chat/ToolParts";
import { extractMessageText } from "../components/chat/MessageActions";

type Hit = { index: number; text: string; call?: string; row?: number };
function indexMessages(messages: UIMessage[], boundary: number) {
  const hits: Hit[] = [];
  // Only the public transcript and the same masked values used by the cards are searchable.
  messages.forEach((message, index) => {
    if (index < boundary) return;
    const check = (text: string, call?: string, row?: number) => {
      hits.push({ index, text, call, row });
    };
    check(String(displayQueryData(extractMessageText(message.parts))));
    for (const p of message.parts) {
      if (!p.type.startsWith("tool-") || p.type === "tool-read_result" || p.type === "tool-report_finding") continue;
      const part = p as ToolPart;
      if (part.input?.title) check(String(displayQueryData(part.input.title)), part.toolCallId);
      for (const result of stepResults(part)) {
        const rows = displayQueryData(result.data);
        if (Array.isArray(rows)) rows.forEach((r, i) => check(JSON.stringify(r), part.toolCallId, i));
      }
    }
  });
  return hits;
}

export function useHistory(id: string, current: UIMessage[], offset: number, collapse: number, scroll: RefObject<HTMLDivElement | null>) {
  const utils = useRpc();
  const [loaded, setPrefix] = useState<UIMessage[]>([]);
  const prefix = useMemo(() => loaded.length === offset && loaded.every((msg, i) => msg.id === current[i]?.id) ? loaded : [], [loaded, offset, current]);
  const [first, setFirst] = useState(offset);
  const loading = useRef(false);
  const [failed, setFailed] = useState(false);
  const [term, setTerm] = useState<string | null>(null);
  const [position, setPosition] = useState(0);
  const [search, setSearch] = useState<UIMessage[]>();
  const origin = useRef<{ top: number; selection?: Range } | null>(null);
  const messages = useMemo(() => prefix.length ? [...prefix, ...current.slice(offset)] : current, [prefix, current, offset]);
  const boundary = collapse <= current.length ? collapse : 0;
  const cursor = Math.max(boundary, offset && !prefix.length ? offset : Math.min(first, current.length));
  const anchor = useRef<{ row: Element; top: number } | null>(null);
  const marker = useRef<HTMLButtonElement>(null);
  const earlier = useCallback(async (before: number, all: boolean) => {
    if (!before) return { prior: [], start: 0 };
    const page = await utils.client.sessions.get.query({ id, before, latest: !all });
    if (!page) throw new Error("Missing history");
    const prior = parseMessages(page.messagesJson);
    if (prior.length !== before || prior.some((m, i) => m.id !== current[i]?.id)) throw new Error("History changed");
    return { prior, start: page.offset };
  }, [id, current, utils]);

  const load = useCallback(async (all = false) => {
    if (loading.current) return;
    loading.current = true;
    try {
      const { prior, start } = await earlier(Math.min(offset, cursor), all);
      const row = scroll.current?.querySelector("[data-role]");
      if (row && !all) anchor.current = { row, top: row.getBoundingClientRect().top };
      if (prior.length) setPrefix([...prior, ...prefix.slice(prior.length)]);
      setFailed(false);
      setFirst(all ? 0 : prior.length ? start : Math.max(0, turnStart(current.slice(0, cursor)) - 1));
    } catch { setFailed(true); }
    finally { loading.current = false; }
  }, [earlier, scroll, cursor, offset, prefix, current]);

  useLayoutEffect(() => {
    const previous = anchor.current;
    anchor.current = null;
    if (previous?.row.isConnected && scroll.current) scroll.current.scrollTop += previous.row.getBoundingClientRect().top - previous.top;
  }, [cursor, scroll]);
  useEffect(() => {
    const node = marker.current;
    if (!node || failed || !scroll.current || term !== null) return;
    const io = new IntersectionObserver(([entry]) => { if (entry.isIntersecting) void load(); }, { root: scroll.current, rootMargin: "16px" });
    io.observe(node);
    return () => io.disconnect();
  }, [cursor, load, failed, scroll, term]);

  const complete = useCallback(async () => {
    try {
      const { prior } = await earlier(offset, true);
      return [...prior, ...current.slice(offset)];
    } catch { toast.error("Couldn't load earlier messages"); return null; }
  }, [earlier, current, offset]);

  const input = useRef<HTMLInputElement>(null);
  const open = term !== null;
  useEffect(() => {
    const find = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "f" || e.shiftKey || !scroll.current) return;
      if (document.activeElement === input.current) return; // second shortcut opens native find
      e.preventDefault();
      const selection = window.getSelection();
      const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : undefined;
      origin.current ??= {
        top: scroll.current.scrollTop,
        selection: range && scroll.current.contains(range.commonAncestorContainer) ? range.cloneRange() : undefined,
      };
      setTerm("");
      input.current?.select();
    };
    window.addEventListener("keydown", find);
    return () => window.removeEventListener("keydown", find);
  }, [scroll]);
  const snapshot = useRef(complete);
  snapshot.current = complete;
  useLayoutEffect(() => {
    if (!open) return;
    const root = scroll.current;
    if (!root) return;
    root.setAttribute("data-searching", "");
    input.current?.focus();
    let active = true;
    void snapshot.current().then(all => { if (active && all) setSearch(all); });
    return () => {
      active = false;
      root.removeAttribute("data-searching");
      root.dispatchEvent(new Event("tracer:search-end"));
      setSearch(undefined);
    };
  }, [open, scroll]);
  useLayoutEffect(() => {
    if (!open && scroll.current && origin.current) {
      const { top, selection } = origin.current;
      origin.current = null;
      scroll.current.scrollTop = top;
      const current = window.getSelection();
      if (selection && !selection.collapsed && current?.isCollapsed && scroll.current.contains(selection.commonAncestorContainer)) {
        current.removeAllRanges();
        current.addRange(selection);
      }
    }
  }, [open, scroll]);
  const index = useMemo(() => indexMessages(search ?? [], boundary), [search, boundary]);
  const needle = term?.trim().toLowerCase();
  const hits = useMemo(() => needle ? index.flatMap(hit => {
    const at = hit.text.toLowerCase().indexOf(needle);
    return at < 0 ? [] : [{ ...hit, text: hit.text.slice(Math.max(0, at - 30), at + needle.length + 70) }];
  }) : [], [needle, index]);
  const selected = hits.length ? position % hits.length : 0;
  const hit = open ? hits[selected] : undefined;
  const target = hit && hit.index < cursor && search?.[hit.index]?.id === messages[hit.index]?.id ? hit.index : undefined;
  const shown = useMemo(() => {
    if (target === undefined || !search) return messages;
    const copy = messages.slice();
    copy[target] = search[target];
    return copy;
  }, [messages, search, target]);
  useLayoutEffect(() => {
    if (!hit || !scroll.current) return;
    const row = scroll.current.querySelector<HTMLElement>(`[data-index="${hit.index}"]`);
    const call = hit.call && row?.querySelector<HTMLElement>(`[data-call="${CSS.escape(hit.call)}"]`);
    const el = call || row;
    if (!el) return;
    el.scrollIntoView({ block: "center" });
    el.setAttribute("data-search-hit", "");
    const tableBefore = el.querySelector<HTMLElement>("[data-result-table]");
    const previousY = tableBefore?.scrollTop;
    let frame = 0, tries = 0;
    const locate = () => {
      if (hit.row === undefined) return;
      const table = el.querySelector<HTMLElement>("[data-result-table]");
      const cell = table?.querySelector<HTMLElement>(`[data-result-row="${hit.row}"]`);
      if (cell) {
        cell.scrollIntoView({ block: "center" });
        cell.setAttribute("data-search-hit", "");
        return;
      }
      if (table) table.scrollTop = hit.row * 31;
      if (++tries < 45) frame = requestAnimationFrame(locate);
    };
    locate();
    return () => {
      cancelAnimationFrame(frame);
      if (tableBefore && previousY !== undefined) tableBefore.scrollTop = previousY;
      el.removeAttribute("data-search-hit");
      el.querySelector("[data-search-hit]")?.removeAttribute("data-search-hit");
    };
  }, [hit, scroll]);
  const move = (delta: number) => setPosition(hits.length ? (selected + delta + hits.length) % hits.length : 0);
  function reset(full: UIMessage[]) {
    setTerm(null);
    setPrefix([]);
    setFirst(Math.max(0, turnStart(full) - 1));
    setFailed(false);
  }
  return { messages: shown, cursor, target, complete, load, reset, find: open && (
    <div className="absolute right-3 top-12 z-30 max-w-[95%] rounded-lg border bg-card p-2 text-xs shadow-md">
      <div className="flex items-center gap-2">
        <input ref={input} aria-label="Find in chat" placeholder="Find in chat" className="min-w-0 px-1" value={term}
          onChange={e => { setTerm(e.target.value); setPosition(0); }}
          onKeyDown={e => {
            if (e.key === "Escape") { e.stopPropagation(); setTerm(null); }
            if (e.key === "Enter") move(e.shiftKey ? -1 : 1);
          }} />
        <span aria-live="polite">{search ? (hit ? selected + 1 : 0) + "/" + hits.length : "…"}</span>
        <button type="button" aria-label="Previous match" onClick={() => move(-1)}>↑</button>
        <button type="button" aria-label="Next match" onClick={() => move(1)}>↓</button>
        <button type="button" aria-label="Close search" onClick={() => setTerm(null)}>×</button>
      </div>
      {hit && <p className="mt-1 max-w-xs break-words text-muted-foreground">{hit.row !== undefined && "Row " + (hit.row + 1) + " · "}{hit.text}</p>}
    </div>
  ), marker: cursor > boundary ? (
    <button ref={marker} type="button" className="self-center text-xs text-muted-foreground hover:underline" onClick={() => void load()}>
      {failed ? "Retry loading earlier messages" : "Earlier messages"}
    </button>
  ) : null };
}
