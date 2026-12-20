import { useEffect, useRef } from "react";

/** Fired when the iOS app returns to the foreground; open views re-check their session. */
export const RESUME_EVENT = "tracer:resume";

export function useOnResume(callback: () => void, sessionId?: string) {
  const ref = useRef(callback);
  ref.current = callback;
  useEffect(() => {
    const handler = () => ref.current();
    const edit = (event: Event) => { if ((event as CustomEvent).detail === sessionId) handler(); };
    window.addEventListener(RESUME_EVENT, handler);
    if (sessionId) window.addEventListener("tracer:edited", edit);
    return () => {
      window.removeEventListener(RESUME_EVENT, handler);
      if (sessionId) window.removeEventListener("tracer:edited", edit);
    };
  }, [sessionId]);
}
