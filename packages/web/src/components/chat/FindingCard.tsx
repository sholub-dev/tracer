import { cn } from "@/lib/utils";
import { Inline, stripInline } from "../../lib/inline-markdown";
import type { CardData } from "../../lib/finding-card";

export function FindingCard({ card, compact = false, children }: { card: CardData; compact?: boolean; children?: React.ReactNode }) {
  const body = cn("text-[15px]/[1.6] text-ink-2 [overflow-wrap:anywhere]", compact && "text-sm/[1.55]");
  // Lead with a reviewed observation when the draft conclusion was withheld.
  const [lead, ...rest] = card.explanation;
  const title = card.incomplete ? stripInline(lead?.statement || "I couldn’t verify an answer.") : stripInline(card.title || card.answer);
  const details = card.incomplete ? rest : card.explanation;
  const gap = card.baselineMissing ? "These comparisons don’t establish the service’s normal range." : card.unknown;
  return (
    <section aria-label="Answer"
      className={cn("min-w-0 rounded-[14px] border bg-card px-6 py-5 shadow-[0_1px_2px_rgb(0_0_0/0.05),0_8px_24px_rgb(0_0_0/0.08)] max-sm:px-4", compact && "px-4 py-3.5")}>
      <h3 className={cn("text-xl/[1.25] font-semibold tracking-tight text-foreground [overflow-wrap:anywhere]", compact && "text-base/[1.25]")}>{title}</h3>
      {!card.incomplete && card.title && card.answer && <p className={cn("mt-2", body)}><Inline text={card.answer} highlight /></p>}
      {children}
      {details.length > 0 && (
        <ol className={cn("mt-4 ml-5 list-decimal space-y-2", body, compact && "mt-3 space-y-1.5")}>
          {details.map((e, i) => <li key={i} className="pl-1"><Inline text={e.statement} highlight /></li>)}
        </ol>
      )}
      {card.action && <p className={cn("mt-4", body)}><Inline text={card.action} /></p>}
      {card.cause?.line && <p className={cn("mt-4", body)}><Inline text={card.cause.line} highlight /></p>}
      {card.cause?.alertLine && <p className={cn("mt-3", body)}><Inline text={card.cause.alertLine} highlight /></p>}
      {!!card.cause?.notShown?.length && <p className="mt-3 text-sm [overflow-wrap:anywhere]">Tests without a match · {card.cause.notShown.join(", ")}</p>}
      {card.cause?.maybe && <p className={cn("mt-3", body)}>Possible cause · <Inline text={card.cause.maybe.statement} /></p>}
      {gap && <p className="mt-4 text-sm text-ink-2 [overflow-wrap:anywhere]"><Inline text={gap} /></p>}
    </section>
  );
}
