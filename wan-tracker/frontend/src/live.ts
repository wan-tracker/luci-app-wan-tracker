import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import type { EventItem, LiveConnection } from './types';

/**
 * Tiny pub/sub for high-frequency SSE payloads (events / conns).
 * Subscribers (live table, globe) update themselves so App doesn't re-render
 * for every streamed row.
 */
type Handler<T> = (payload: T) => void;

function createChannel<T>() {
  const subs = new Set<Handler<T>>();
  return {
    emit(payload: T) {
      subs.forEach((fn) => fn(payload));
    },
    on(fn: Handler<T>) {
      subs.add(fn);
      return () => {
        subs.delete(fn);
      };
    },
  };
}

export const liveEvents = createChannel<EventItem[]>(); // oldest → newest
export const liveConns = createChannel<LiveConnection[]>();
/** Optimistic per-IP flag updates after a watch / ban action. */
export const liveIpPatch = createChannel<{ ip: string; is_watched?: boolean; is_banned?: boolean }>();

/**
 * FLIP row animation: children carrying `data-flip="<key>"` glide from their previous
 * position to the new one; newcomers slide in from one row above. No opacity fades.
 */
export function useFlip(container: RefObject<HTMLElement | null>, dep: unknown, durationMs = 300) {
  const prev = useRef<Map<string, number>>(new Map());
  useLayoutEffect(() => {
    const root = container.current;
    if (!root) return;
    const nodes = Array.from(root.querySelectorAll<HTMLElement>('[data-flip]'));
    const next = new Map<string, number>();
    for (const n of nodes) next.set(n.dataset.flip as string, n.offsetTop);
    const hadPrev = prev.current.size > 0;
    const moved: HTMLElement[] = [];
    for (const n of nodes) {
      const key = n.dataset.flip as string;
      const before = prev.current.get(key);
      const dy = before !== undefined ? before - (next.get(key) as number) : hadPrev ? -n.offsetHeight : 0;
      if (Math.abs(dy) > 0.5) {
        n.style.transition = 'none';
        n.style.transform = `translateY(${dy}px)`;
        moved.push(n);
      }
    }
    prev.current = next;
    if (!moved.length) return;
    void root.offsetHeight; // commit the inverted positions before animating back
    for (const n of moved) {
      n.style.transition = `transform ${durationMs}ms cubic-bezier(0.22, 0.8, 0.24, 1)`;
      n.style.transform = '';
    }
  }, [dep]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** Number that glides to its new value (writes textContent directly, no React re-render per frame). */
export function useTweenedText(
  ref: RefObject<HTMLElement | null>,
  value: number,
  format: (v: number) => string,
  durationMs = 900
) {
  const cur = useRef(value);
  const fmtRef = useRef(format);
  fmtRef.current = format;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const from = cur.current;
    const to = value;
    if (from === to) {
      el.textContent = fmtRef.current(to);
      return;
    }
    const t0 = performance.now();
    let raf = 0;
    const step = (now: number) => {
      const p = Math.min(1, (now - t0) / durationMs);
      const eased = 1 - Math.pow(1 - p, 3);
      cur.current = from + (to - from) * eased;
      el.textContent = fmtRef.current(cur.current);
      if (p < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [ref, value, durationMs]);
}
