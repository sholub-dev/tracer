import { useCallback, useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { ArrowUp, CornerDownRight, FileText, Paperclip, Square, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { IconButton } from "../common/IconButton";

export type Attachment = { file: File; url: string | null };

export const RUN_PLACEHOLDER = "Wait for the run to finish, or press Stop";
export const STEER_PLACEHOLDER = "Queue a message for after the reply, or steer it now";

/** On a touch screen Enter is a newline key; the send button sends. */
export function enterSends(e: { key: string; shiftKey: boolean; nativeEvent: { isComposing: boolean } }): boolean {
  return e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !window.matchMedia("(pointer: coarse)").matches;
}

const ATTACH_ACCEPT = "image/*,text/*,.md,.json,.csv,.log,application/pdf";

interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  placeholder: string;
  canSend: boolean;
  streaming?: boolean;
  onStop?: () => void;
  /** Sends the text to the running reply; shown while streaming. Send then queues. */
  onSteer?: () => void;
  canSteer?: boolean;
  /** False where Esc does not stop the run, so the button label does not promise it. */
  escStops?: boolean;
  disabled?: boolean;
  attachments?: Attachment[];
  onAttach?: (files: FileList) => void;
  onRemoveAttachment?: (index: number) => void;
  sources?: ReactNode;
  cost?: ReactNode;
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
  autoFocus?: boolean;
  compact?: boolean;
}

export function Composer({
  value,
  onChange,
  onSubmit,
  placeholder,
  canSend,
  streaming = false,
  onStop,
  onSteer,
  canSteer = false,
  escStops = true,
  disabled = false,
  attachments = [],
  onAttach,
  onRemoveAttachment,
  sources,
  cost,
  textareaRef,
  autoFocus,
  compact = false,
}: ComposerProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const ownTextareaRef = useRef<HTMLTextAreaElement>(null);
  const inputRef = textareaRef ?? ownTextareaRef;

  // WebKit sizes the field to its value only, so an empty field cuts off a placeholder that wraps.
  const fit = useCallback(() => {
    const ta = inputRef.current;
    if (!ta) return;
    ta.style.minHeight = "";
    if (!ta.value) ta.style.minHeight = `${ta.scrollHeight}px`;
  }, [inputRef]);
  useLayoutEffect(fit, [fit, value, placeholder]);
  useEffect(() => {
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [fit]);

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
      className="rounded-xl border border-input bg-card shadow-xs transition-[border-color,box-shadow] duration-150 focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/25"
    >
      {attachments.length > 0 && (
        <ul className="flex flex-wrap gap-2 px-3 pt-3" aria-label="Attachments">
          {attachments.map((a, i) => (
            <li key={`${a.file.name}-${i}`} className="group/att relative">
              {a.url ? (
                <img src={a.url} alt={a.file.name} className="size-14 rounded-md border object-cover" />
              ) : (
                <span className="flex h-14 max-w-[180px] items-center gap-1.5 rounded-md border bg-muted px-2.5 text-xs text-ink-2">
                  <FileText className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate">{a.file.name}</span>
                </span>
              )}
              <IconButton
                label={`Remove ${a.file.name}`}
                variant="secondary"
                size="icon-xs"
                className="absolute -top-2 -right-2 rounded-full border bg-card shadow-xs transition-opacity group-focus-within/att:opacity-100 group-hover/att:opacity-100 [@media(hover:hover)]:opacity-0"
                onClick={() => onRemoveAttachment?.(i)}
              >
                <X />
              </IconButton>
            </li>
          ))}
        </ul>
      )}
      <Textarea
        ref={inputRef}
        rows={1}
        value={value}
        autoFocus={autoFocus}
        disabled={disabled}
        aria-label="Message"
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (streaming && onSteer) onSteer();
            else onSubmit();
          } else if (enterSends(e)) {
            e.preventDefault();
            onSubmit();
          }
        }}
        onPaste={(e) => {
          if (onAttach && e.clipboardData.files?.length) {
            e.preventDefault();
            onAttach(e.clipboardData.files);
          }
        }}
        className={cn(
          "max-h-[200px] resize-none overflow-y-auto rounded-xl border-0 bg-transparent shadow-none focus-visible:ring-0 disabled:opacity-60 dark:bg-transparent",
          compact ? "min-h-10 px-3 pt-2.5 pb-1 text-sm md:text-sm" : "min-h-11 px-4 pt-3 pb-1 text-base md:text-base",
        )}
      />
      <div className={cn("flex items-center gap-1.5 pb-2", compact ? "px-1.5" : "px-2")}>
        {onAttach && (
          <>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={ATTACH_ACCEPT}
              className="hidden"
              onChange={(e) => {
                if (e.target.files) onAttach(e.target.files);
                e.target.value = "";
              }}
            />
            <IconButton label="Attach files" disabled={disabled} onClick={() => fileInputRef.current?.click()}>
              <Paperclip />
            </IconButton>
          </>
        )}
        {/* On a phone the steer buttons need the row; the source picker returns when the reply ends. */}
        <div className={cn("flex min-w-0 items-center gap-1.5 overflow-x-auto no-scrollbar", streaming && onSteer && "max-sm:hidden")}>{sources}</div>
        <span className="flex-1" />
        {cost}
        {streaming && onSteer && (
          <>
            <Button type="button" variant="outline" size="sm" className="max-sm:size-8 max-sm:px-0" disabled={!canSteer || disabled} onClick={onSteer} title="Steer (Ctrl/Cmd+Enter)" aria-label="Steer the reply now">
              <CornerDownRight />
              <span className="max-sm:sr-only">Steer</span>
            </Button>
            <IconButton label="Queue (Enter)" variant="secondary" type="submit" className="rounded-full" disabled={!canSend || disabled}>
              <ArrowUp />
            </IconButton>
          </>
        )}
        {/* Stop can synchronously end the stream. Its click must not turn into a submit on the same DOM button. */}
        {streaming ? (
          <IconButton
            key="stop"
            label={escStops ? "Stop (Esc)" : "Stop"}
            variant="secondary"
            className="rounded-full bg-foreground text-background hover:bg-foreground/85 hover:text-background"
            onClick={onStop}
          >
            <Square className="size-3 fill-current" />
          </IconButton>
        ) : (
          <IconButton key="send" label="Send (Enter)" variant="default" type="submit" className="rounded-full" disabled={!canSend || disabled}>
            <ArrowUp />
          </IconButton>
        )}
      </div>
    </form>
  );
}
