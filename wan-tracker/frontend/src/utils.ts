import type { CategoryDef, Direction } from './types';

export const CATEGORIES: CategoryDef[] = [
  { id: 'uncategorized', label: '未分类', color: '#71717a', chipColor: 'default' },
  { id: 'trusted', label: '可信 / 白名单', color: '#10b981', chipColor: 'success' },
  { id: 'service', label: '正常服务 / CDN', color: '#3b82f6', chipColor: 'accent' },
  { id: 'scanner', label: '扫描 / 探测', color: '#f59e0b', chipColor: 'warning' },
  { id: 'suspicious', label: '可疑 / 风险', color: '#ef4444', chipColor: 'danger' },
  { id: 'watched', label: '重点追踪', color: '#a855f7', chipColor: 'accent' },
];

export const CAT_MAP: Record<string, CategoryDef> = Object.fromEntries(
  CATEGORIES.map((c) => [c.id, c])
);

export const DIRECTION_META: Record<
  Direction,
  { label: string; short: string; color: 'danger' | 'success' | 'accent'; dotClass: string }
> = {
  inbound_blocked: {
    label: '外网入站 · 拦截',
    short: '入站拦截',
    color: 'danger',
    dotClass: 'bg-rose-500',
  },
  inbound_allowed: {
    label: '外网入站 · 放行',
    short: '入站放行',
    color: 'success',
    dotClass: 'bg-emerald-500',
  },
  outbound: {
    label: '内网出站',
    short: '内网出站',
    color: 'accent',
    dotClass: 'bg-sky-500',
  },
};

export function fmtBytes(bytes: number | undefined | null): string {
  let b = Number(bytes || 0);
  if (b < 1024) return `${Math.round(b)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let idx = -1;
  do {
    b /= 1024;
    idx++;
  } while (b >= 1024 && idx < units.length - 1);
  return `${b.toFixed(b >= 100 ? 0 : 1)} ${units[idx]}`;
}

export function fmtRateSplit(bps: number | undefined | null): { num: string; unit: string } {
  let b = Number(bps || 0);
  if (b < 1024) return { num: String(Math.round(b)), unit: 'B/s' };
  const units = ['KB/s', 'MB/s', 'GB/s'];
  let idx = -1;
  do {
    b /= 1024;
    idx++;
  } while (b >= 1024 && idx < units.length - 1);
  return { num: b.toFixed(b >= 100 ? 0 : b >= 10 ? 1 : 2), unit: units[idx] };
}

export function fmtBps(bps: number | undefined | null): string {
  const { num, unit } = fmtRateSplit(bps);
  return `${num} ${unit}`;
}

export function fmtTime(ts: number | undefined | null): string {
  if (!ts) return '—';
  const d = new Date(ts * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function fmtShortTime(ts: number | undefined | null): string {
  if (!ts) return '—';
  const d = new Date(ts * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function fmtClock(ts: number | undefined | null): string {
  if (!ts) return '';
  const d = new Date(ts * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    throw new Error(await res.text());
  }
  return res.json();
}

/** Message of an apiFetch error: the backend's {"detail": ...} when present. */
export function errText(e: unknown, fallback: string): string {
  const m = e instanceof Error ? e.message : '';
  try {
    const d = JSON.parse(m)?.detail;
    if (typeof d === 'string' && d) return d;
  } catch {
    // not JSON
  }
  return m || fallback;
}
