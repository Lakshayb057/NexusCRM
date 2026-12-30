import { useEffect, useRef, useCallback } from 'react';

/**
 * Returns a debounced version of `fn` that coalesces rapid calls within `delay` ms.
 */
export function useDebouncedCallback(fn, delay = 800) {
  const fnRef = useRef(fn);
  const timerRef = useRef(null);

  useEffect(() => {
    fnRef.current = fn;
  }, [fn]);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  return useCallback((...args) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      fnRef.current(...args);
    }, delay);
  }, [delay]);
}

/**
 * Subscribes to multiple Socket.io events and coalesces bursts into a single debounced callback.
 */
export function useDebouncedSocketEvents(socket, events, callback, delay = 800, deps = []) {
  const debouncedHandler = useDebouncedCallback(callback, delay);

  useEffect(() => {
    if (!socket || !Array.isArray(events) || events.length === 0) return;
    events.forEach((evt) => socket.on(evt, debouncedHandler));
    return () => {
      events.forEach((evt) => socket.off(evt, debouncedHandler));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [socket, debouncedHandler, ...deps]);
}
