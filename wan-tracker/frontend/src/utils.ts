import type { CampaignNetwork, CategoryDef, Direction, ScanCampaign } from './types';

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

export function networkImpact(c: ScanCampaign, n: CampaignNetwork) {
  const [start, bits] = n.cidr.split('/');
  const v6 = start.includes(':');
  const total = 1n << BigInt((v6 ? 128 : 32) - Number(bits));
  const other = total - BigInt(n.count);
  const group = `${c.key} ${c.asn_org}`.trim();
  const scope = c.asn > 0
    ? `只封选中的网段，不封整个 ${group}。该网段按扫描 IP 划分，可能包含其他运营商或租户的地址。`
    : '只封选中的网段，包括以后换用该网段地址的主机。';
  const end = v6 ? '' : start.split('.').map((octet, i) => {
    const hostBits = Math.max(0, Math.min(8, 8 * (i + 1) - Number(bits)));
    return Number(octet) + 2 ** hostBits - 1;
  }).join('.');
  const range = v6 ? n.cidr : `${start} – ${end}`;
  const coverage = `共 ${total.toLocaleString()} 个地址，本组 24 小时内有 ${n.count} 个扫描 IP，另有 ${other.toLocaleString()} 个地址也在封禁范围内。`;
  const outbound = n.outbound ? `近 24 小时已有到该网段 ${n.outbound} 个不同 IP 的出站记录，封禁后将无法再连接这些地址。` : '';
  const effect = '封禁期间，来自该网段的流量会被丢弃，路由器和内网设备也无法访问该网段的任何端口。正常网站、API 或 VPN 也可能中断。';
  return { scope, range, coverage, outbound, effect };
}

export function confirmNetworkBan(cidr: string, hours: number, impact?: ReturnType<typeof networkImpact>): boolean {
  const width = cidr.includes(':') ? 128 : 32;
  const prefix = cidr.split('/')[1];
  const size = width - Number(prefix);
  if (!/^\d+$/.test(prefix) || size < 0 || size > (width === 32 ? 16 : 96)) {
    window.alert('请输入有效的 CIDR 网段，IPv4 最宽为 /16，IPv6 最宽为 /32。');
    return false;
  }
  if (size === 0) return true; // /32 (IPv4) and /128 (IPv6) are single hosts.
  const count = size <= 32 ? (2 ** size).toLocaleString() : `2^${size}`;
  const duration = hours === 0 ? '永久' : hours % 24 === 0 ? `${hours / 24} 天` : `${hours} 小时`;
  const details = impact
    ? [impact.scope, impact.range, impact.coverage, impact.outbound, impact.effect].filter(Boolean).join('\n')
    : `将双向阻断全部 ${count} 个地址，包括未参与扫描的地址。路由器和内网设备也将无法访问该网段。`;
  return window.confirm(`确认拉黑整个网段 ${cidr}（${duration}）？\n\n${details}\n\n原有单 IP 规则不变。可在防火墙黑名单中单独解封该网段。`);
}

export async function unban(ip: string): Promise<string | undefined> {
  const res = await apiFetch<{ covered_by?: string }>(`/api/bans/${encodeURIComponent(ip)}`, { method: 'DELETE' });
  return res.covered_by;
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
