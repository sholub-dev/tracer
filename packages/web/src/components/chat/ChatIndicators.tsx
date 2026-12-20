import { useEffect, useState } from "react";
import type { UIMessage } from "ai";
import { ArrowDown, Loader2 } from "lucide-react";
import { activityStatus } from "./activity";
import { IconButton } from "../common/IconButton";

/** Keep elapsed time outside the live region so screen readers only announce phase changes. */
function Elapsed() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const start = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <span role="timer" aria-label="Time in this step" className="ml-auto shrink-0 text-xs tabular-nums">
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
    </span>
  );
}

/** Pinned above the composer, even when the activity list has scrolled offscreen. */
export function ActivityLine({ message, reconnecting, phase }: { phase?: string; message?: UIMessage; reconnecting?: boolean }) {
  const parts = message?.role === "assistant" ? message.parts : [];
  const label = reconnecting ? "Reconnecting to Tracer" : phase || activityStatus(parts, true).label;
  return (
    <div className="mb-2 flex items-center gap-2 rounded-lg border border-primary/15 bg-primary-tint px-3 py-2 text-[13px]/5 font-medium text-primary">
      <Loader2 aria-hidden className="size-4 shrink-0 animate-spin" />
      <span role="status" className="line-clamp-2 min-w-0 [overflow-wrap:anywhere]">{label}</span>
      <Elapsed key={label} />
    </div>
  );
}

export function ScrollToBottomButton({
  isAtBottom,
  scrollToBottom,
}: {
  isAtBottom: boolean;
  scrollToBottom: (opts?: { animation?: "instant" | "smooth" }) => void;
}) {
  if (isAtBottom) return null;
  return (
    <IconButton
      label="Scroll to bottom"
      variant="outline"
      className="absolute bottom-full left-1/2 mb-1.5 -translate-x-1/2 rounded-full bg-card shadow-sm animate-in fade-in duration-150"
      onClick={() => scrollToBottom({ animation: "instant" })}
    >
      <ArrowDown />
    </IconButton>
  );
}
