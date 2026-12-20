import { createContext, useEffect, useState } from "react";
import type { RefObject } from "react";
import { cn } from "@/lib/utils";
import { scrollUnderHeader } from "@/lib/hooks";

export const SummaryRegistry = createContext<((el: HTMLElement) => () => void) | undefined>(undefined);
// The sticky session header height, so a section under it does not count as visible.
const TOP_OFFSET = 56;

/** Phone-only tabs on the right edge; each one scrolls the transcript to one analysis summary. */
export function SummaryTabs({ scrollRef, sections }: { scrollRef: RefObject<HTMLDivElement | null>; sections: HTMLElement[] }) {
  const [active, setActive] = useState(0);
  useEffect(() => {
    const root = scrollRef.current;
    if (!root || sections.length === 0) return;
    const visible = new Set<Element>();
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) visible.add(e.target);
          else visible.delete(e.target);
        }
        const i = sections.findIndex((el) => visible.has(el));
        if (i >= 0) setActive(i);
      },
      { root, rootMargin: `-${TOP_OFFSET}px 0px -40% 0px` },
    );
    for (const el of sections) io.observe(el);
    return () => io.disconnect();
  }, [scrollRef, sections]);

  if (sections.length < 2) return null;

  const go = (el: HTMLElement) => {
    const root = scrollRef.current;
    if (!root) return;
    scrollUnderHeader(root, el, window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth");
  };

  return (
    <nav aria-label="Summaries" className="absolute top-1/2 right-0 z-10 flex -translate-y-1/2 flex-col gap-1.5 sm:hidden">
      {sections.map((el, i) => (
        <button
          key={i}
          type="button"
          aria-label={`Go to summary ${i + 1}`}
          aria-current={i === active ? "true" : undefined}
          onClick={() => go(el)}
          className={cn(
            "flex h-7 w-5 items-center justify-center rounded-l-md border border-r-0 text-[11px] leading-none font-medium shadow-sm",
            i === active ? "border-primary bg-primary text-primary-foreground" : "bg-card text-muted-foreground",
          )}
        >
          {i + 1}
        </button>
      ))}
    </nav>
  );
}
