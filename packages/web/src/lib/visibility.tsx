import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

// Once revealed, keep disclosures, selection and chart state while reading elsewhere.
export function useNear<T extends HTMLElement>(margin = 240, once = true, enabled = true) {
  const ref = useRef<T>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!enabled || !element || (once && near)) return;
    if (typeof IntersectionObserver === "undefined") { setNear(true); return; }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting && once) {
        const search = element.closest("[data-searching]");
        if (search) search.addEventListener("tracer:search-end", () => {
          if (element.isConnected && !window.getSelection()?.containsNode(element, true)) setNear(false);
        }, { once: true });
      }
      setNear(entry.isIntersecting);
    }, { rootMargin: margin + "px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [margin, once, once && near, enabled]);
  return { ref, near };
}

export const revealEvent = "tracer:reveal";
export function revealAll(root: ParentNode, restore?: (() => void)[]) {
  for (const el of root.querySelectorAll("[data-deferred]")) el.dispatchEvent(new CustomEvent(revealEvent, { detail: restore }));
}

export function Deferred({ height, children }: { height: number; children: ReactNode }) {
  const { near, ref } = useNear<HTMLDivElement>();
  const [forced, force] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const reveal = (event: Event) => {
      (event as CustomEvent<(() => void)[]>).detail?.push(() => force(false));
      force(true);
    };
    el.addEventListener(revealEvent, reveal);
    return () => el.removeEventListener(revealEvent, reveal);
  }, []);
  return <div ref={ref} data-deferred={!near && !forced || undefined}>
    {near || forced ? children : <div style={{ height }} />}
  </div>;
}
