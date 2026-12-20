/** The AI SDK and MCP combine cancellation signals even on iOS versions before 17.4. */
export function ensureSdkAbortSignals() {
  AbortSignal.timeout ??= timeoutSignal;
  AbortSignal.any ??= (signals) => {
    const controller = new AbortController();
    const abort = (event: Event) => {
      for (const signal of signals) signal.removeEventListener("abort", abort);
      controller.abort((event.target as AbortSignal).reason);
    };
    const stopped = signals.find(signal => signal.aborted);
    if (stopped) return stopped;
    for (const signal of signals) signal.addEventListener("abort", abort);
    return controller.signal;
  };
}

/** A signal that aborts after `ms`. Not AbortSignal.timeout: it needs iOS 16, and the app supports iOS 15. */
export function timeoutSignal(ms: number): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("The operation timed out", "TimeoutError")), ms);
  (timer as { unref?: () => void }).unref?.();
  return controller.signal;
}
