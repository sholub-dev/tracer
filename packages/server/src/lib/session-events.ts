import { createFeed } from "./feed.js";

const feed = createFeed<string>();

/** Notifies with a session id whenever its chat_sessions row is created, changed (status/title/order) or deleted, and after each model call it pays for. */
export function sessionChanged(...ids: string[]): void {
  for (const id of ids) changed("session", id);
}

/** Yields each changed session id until `signal` aborts. */
export const sessionChanges = feed.subscribe;

// Only change hints cross tabs. Titles, alerts and transcripts stay behind authenticated queries.
type Topic = "edited" | "session" | "title" | "viewed" | "timer" | "cost" | "monitors" | "firings" | "reset";
type Notice = { topic: Topic; id: string; revision: string };
const notices = createFeed<Notice | null>([null]);
let revision = crypto.randomUUID();
export const currentRevision = () => revision;

export const timerListeners = new Set<() => void>();

export function changed(topic: Topic, id = "") {
  revision = crypto.randomUUID();
  if (topic === "timer" || topic === "reset") for (const listener of timerListeners) listener();
  notices.emit({ revision, topic, id });
  if (id) feed.emit(id);
}

export async function* notifications(signal?: AbortSignal) {
  for await (const notice of notices.subscribe(signal)) {
    yield notice ?? { topic: "ready" as const, id: "", revision };
  }
}
