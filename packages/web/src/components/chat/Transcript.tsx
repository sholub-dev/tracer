import type { ReactNode, RefObject } from "react";
import { cn } from "@/lib/utils";
import { normalizeClipboard } from "../../lib/chat-utils";
import { ScrollToBottomButton } from "./ChatIndicators";
import { useCallback, useState, useSyncExternalStore } from "react";
import { SummaryRegistry, SummaryTabs } from "./SummaryTabs";

/** Centered reading column shared by the transcript, the dock and the session header. */
export const COLUMN = "mx-auto w-full max-w-[808px] px-4 sm:px-6";

const phone = typeof window === "undefined" ? null : window.matchMedia("(max-width: 639px)");
const onWidth = (cb: () => void) => {
  phone?.addEventListener("change", cb);
  return () => phone?.removeEventListener("change", cb);
};

interface TranscriptProps {
  scrollRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  isAtBottom: boolean;
  scrollToBottom: (opts?: { animation?: "instant" | "smooth" }) => void;
  /** Rendered first inside the scroll container (e.g. the sticky session header). */
  header?: ReactNode;
  compact?: boolean;
  children: ReactNode;
  /** Pinned under the scroll area: timer bar and composer. */
  dock: ReactNode;
}

/** Scrolling message column with the composer dock below it; place inside a flex column. */
export function Transcript({ scrollRef, contentRef, isAtBottom, scrollToBottom, header, compact = false, children, dock }: TranscriptProps) {
  const narrow = useSyncExternalStore(onWidth, () => !!phone?.matches, () => false);
  const [sections, setSections] = useState<HTMLElement[]>([]);
  const register = useCallback((node: HTMLElement) => {
    setSections(prev => [...prev, node].sort((a, b) => a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    return () => setSections(prev => prev.filter(s => s !== node));
  }, []);
  const column = compact ? "w-full px-5" : COLUMN;
  return (
    <>
      <div className="relative min-h-0 flex-1">
        <div ref={scrollRef} className="h-full overflow-x-hidden overflow-y-auto" onCopy={normalizeClipboard}>
          <div ref={contentRef} className="flex min-h-full flex-col bg-background">
            {header}
            <div className={cn(column, "flex flex-1 flex-col justify-end space-y-8 pb-6", compact ? "pt-5" : "pt-6")}><SummaryRegistry.Provider value={narrow ? register : undefined}>{children}</SummaryRegistry.Provider></div>
          </div>
        </div>
        {narrow && <SummaryTabs scrollRef={scrollRef} sections={sections} />}
      </div>
      <div className="relative z-10 bg-background before:pointer-events-none before:absolute before:inset-x-0 before:bottom-full before:h-10 before:bg-linear-to-t before:from-background before:to-transparent">
        <ScrollToBottomButton isAtBottom={isAtBottom} scrollToBottom={scrollToBottom} />
        <div className={cn(column, compact ? "pt-1 pb-3" : "pt-1 pb-4")}>{dock}</div>
      </div>
    </>
  );
}
