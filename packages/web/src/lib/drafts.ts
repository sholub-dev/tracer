import { MAX_REQUEST_BYTES } from "@tracer-sh/shared";
import { useSyncExternalStore } from "react";

// Tab-local only. Keep Files across navigation, never blob URLs or base64 copies.
export type Draft = { text: string; files: File[] };
const drafts = new Map<string, Draft>();
export const heldQueues = new Map<string, Draft[]>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useDraft(id: string) {
  return useSyncExternalStore(subscribe, () => drafts.get(id), () => undefined);
}

export function saveDraft(id: string, draft?: Draft) {
  if (draft?.text || draft?.files.length) drafts.set(id, draft);
  else drafts.delete(id);
  for (const listener of listeners) listener();
}

export function recoverDraft(id: string, draft: Draft) {
  const newer = drafts.get(id);
  saveDraft(id, newer ? {
    text: [draft.text, newer.text].filter(Boolean).join("\n"),
    files: [...draft.files, ...newer.files],
  } : draft);
}

export const tooLarge = "This message exceeds 64 MiB after encoding. Remove files or split the message.";
export function checkRequestSize(body: BodyInit | null | undefined) {
  // The transport already serialized the request, including previews. UTF-8 needs at most three bytes per UTF-16 unit.
  if (typeof body === "string" && body.length * 3 > MAX_REQUEST_BYTES && new Blob([body]).size > MAX_REQUEST_BYTES)
    throw new Error(tooLarge);
}
