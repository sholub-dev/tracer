type Callback = (part: Record<string, unknown>, cursor: string) => void;

/**
 * Minimal pub/sub with ordered replay buffer.
 * Late subscribers get full replay of buffered parts, then live events.
 */
export class StreamBroadcaster {
  private buffer: Record<string, unknown>[] = [];
  private generation = crypto.randomUUID();
  private marked = 0;
  private phaseLabel = "";

  phase(label: string) {
    if (label === this.phaseLabel) return;
    this.phaseLabel = label;
    this.emit({ type: "data-phase", transient: true, data: label });
  }

  // The last entry can still grow through delta merging. The cursor includes its acknowledged character count.
  private cursor(end: number) {
    const tail = this.buffer[end - 1]?.delta;
    return this.generation + ":" + end + ":" + (typeof tail === "string" ? tail.length : 0);
  }

  private position(cursor: string) {
    const [generation, index, chars] = cursor.split(":");
    const end = Number(index), length = Number(chars);
    if (generation !== this.generation || !Number.isSafeInteger(end) || end < 1 || end > this.buffer.length) return;
    const delta = this.buffer[end - 1].delta;
    const total = typeof delta === "string" ? delta.length : 0;
    if (Number.isSafeInteger(length) && length >= 0 && length <= total) return { end, length, total };
  }

  accepts(cursor: string) {
    return !!this.position(cursor);
  }

  private subscribers = new Set<Callback>();
  private doneCallbacks = new Set<() => void>();
  private _done = false;

  get done(): boolean {
    return this._done;
  }

  emit(part: Record<string, unknown>): void {
    if (this._done) return;
    this.bufferPart(part);
    this.send(part);
  }

  /** Marks the end of the buffer: a later rewind keeps everything up to here. */
  mark(): void {
    this.marked = this.buffer.length;
  }

  /**
   * Drops the parts after the mark from the replay buffer and sends `part` to live subscribers only,
   * so late subscribers do not see them. Nothing is sent when nothing came after the mark.
   */
  rewind(part: Record<string, unknown>): void {
    if (this._done || this.buffer.length === this.marked) return;
    this.buffer.length = this.marked;
    this.generation = crypto.randomUUID();
    this.phaseLabel = "";
    this.send(part);
  }

  private send(part: Record<string, unknown>): void {
    for (const cb of this.subscribers) {
      try { cb(part, this.cursor(this.buffer.length)); } catch (err) { console.warn("[StreamBroadcaster] subscriber error:", err); }
    }
  }

  // Consecutive deltas of one block are merged so replay is a few parts, not thousands.
  // The last entry is replaced, never mutated: it may already be held by a subscriber.
  private bufferPart(part: Record<string, unknown>): void {
    const last = this.buffer[this.buffer.length - 1];
    if (
      last && this.buffer.length > this.marked
      && (part.type === "text-delta" || part.type === "reasoning-delta")
      && last.type === part.type
      && last.id === part.id
      && typeof last.delta === "string"
      && typeof part.delta === "string"
    ) {
      this.buffer[this.buffer.length - 1] = { ...last, delta: last.delta + part.delta };
      return;
    }
    this.buffer.push(part);
  }

  /** Subscribe to parts. Replays buffer immediately, then delivers live events. Returns unsubscribe fn. */
  subscribe(cb: Callback, cursor = ""): () => void {
    const position = this.position(cursor);
    const start = position ? position.end - Number(position.total > position.length) : 0;
    for (let i = start; i < this.buffer.length; i++) {
      const original = this.buffer[i];
      const part = position && i === position.end - 1 ? { ...original, delta: String(original.delta).slice(position.length) } : original;
      try { cb(part, this.cursor(i + 1)); } catch (err) { console.warn("[StreamBroadcaster] replay error:", err); }
    }

    if (this._done) {
      // Stream already finished — nothing more to deliver
      return () => {};
    }

    this.subscribers.add(cb);
    return () => { this.subscribers.delete(cb); };
  }

  /** Register a callback for when the stream finishes. Returns unregister fn. */
  onDone(cb: () => void): () => void {
    if (this._done) {
      // Already done — fire immediately
      try { cb(); } catch (err) { console.warn("[StreamBroadcaster] onDone immediate error:", err); }
      return () => {};
    }
    this.doneCallbacks.add(cb);
    return () => { this.doneCallbacks.delete(cb); };
  }

  /** Mark the stream as finished. Fires done callbacks and clears subscribers. */
  finish(): void {
    if (this._done) return;
    this._done = true;
    for (const cb of this.doneCallbacks) {
      try { cb(); } catch (err) { console.warn("[StreamBroadcaster] done callback error:", err); }
    }
    this.subscribers.clear();
    this.doneCallbacks.clear();
  }
}
