import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Ban, Search, ShieldOff, Star } from 'lucide-react';
import type { EventItem, LiveConnection } from '../types';
import { apiFetch, fmtBps, fmtBytes, fmtShortTime } from '../utils';
import { liveConns, liveEvents, liveIpPatch, useFlip } from '../live';
import { DirectionChip } from './IpDetailDrawer';
import { IntentBadge } from './IntentBadge';
import { assessEvent, riskRank } from '../intent';

export type LiveMode = 'events' | 'conns';

interface Props {
  mode: LiveMode;
  onModeChange: (m: LiveMode) => void;
  onOpenIp: (ip: string) => void;
  onToggleWatch: (ip: string, next: boolean) => void;
  onBanToggle: (ip: string, banned: boolean) => void;
}

const MAX_KEPT = 100;
// New events are released in one batch per tick (instead of trickling row by row every ~60ms).
const TICK_MS = 650;
// Scrolling the list more than this away from the top freezes it.
const PAUSE_AT_PX = 6;
const connKey = (c: LiveConnection) => `${c.proto}|${c.remote_ip}|${c.remote_port}|${c.local_ip}|${c.local_port}`;

function matches(q: string, hay: string) {
  return !q || hay.toLowerCase().includes(q);
}

type Row = EventItem | LiveConnection;
function rowMatches(r: Row, dir: string, q: string) {
  const dirOk = dir === 'all' || (dir === 'risky' ? riskRank(assessEvent(r)?.risk ?? 'info') >= 2 : r.direction === dir);
  return (
    dirOk &&
    matches(q, `${r.remote_ip} ${r.local_ip} ${r.local_host} ${r.alias || ''} ${r.country_name || ''} ${r.asn_org || ''} ${r.local_port} ${r.remote_port}`)
  );
}

// Later hits of an already-listed (merged) row: refresh its counters in place, never reorder.
type HitPatch = Pick<EventItem, 'hits' | 'last_ts' | 'att_10m' | 'att_24h' | 'scan_ports' | 'fanout' | 'threats'>;
const patchOf = (e: EventItem): HitPatch => ({
  hits: e.hits,
  last_ts: e.last_ts,
  att_10m: e.att_10m,
  att_24h: e.att_24h,
  scan_ports: e.scan_ports,
  fanout: e.fanout,
  threats: e.threats,
});

export const LiveFeed: React.FC<Props> = ({ mode, onModeChange, onOpenIp, onToggleWatch, onBanToggle }) => {
  const [dir, setDir] = useState('all');
  const [search, setSearch] = useState('');
  const [events, setEvents] = useState<EventItem[]>([]); // newest first
  const [conns, setConns] = useState<LiveConnection[]>([]);
  const [version, setVersion] = useState(0);
  const [paused, setPaused] = useState(false);
  const [pending, setPending] = useState(0);
  const queueRef = useRef<EventItem[]>([]);
  const seenRef = useRef<Set<number>>(new Set());
  const patchRef = useRef(new Map<number, HitPatch>());
  const pausedRef = useRef(false);
  const pendingRef = useRef(0);
  const heldConnsRef = useRef<LiveConnection[] | null>(null);
  const desktopScrollRef = useRef<HTMLDivElement>(null);
  const mobileRef = useRef<HTMLDivElement>(null); // phone card list: scroller + FLIP root

  const q = search.trim().toLowerCase();
  const matchRef = useRef((r: Row) => rowMatches(r, dir, q));
  matchRef.current = (r: Row) => rowMatches(r, dir, q);

  // Seed with the latest rows from the server, then the SSE stream takes over.
  useEffect(() => {
    let alive = true;
    apiFetch<{ connections: LiveConnection[]; recent_events: EventItem[] }>('/api/live?limit=200')
      .then((d) => {
        if (!alive) return;
        const rows = d.recent_events || [];
        rows.forEach((r) => seenRef.current.add(r.id));
        setEvents((prev) => (prev.length ? prev : rows));
        setConns((prev) => (prev.length ? prev : d.connections || []));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // Incoming events are queued and released together once per tick. While the user has scrolled
  // into the list, nothing is released (the rows stay put) and only the "new events" counter moves.
  useEffect(() => {
    const off = liveEvents.on((items) => {
      for (const it of items) {
        if (seenRef.current.has(it.id)) {
          const qi = queueRef.current.findIndex((x) => x.id === it.id);
          if (qi >= 0) queueRef.current[qi] = { ...queueRef.current[qi], ...patchOf(it) };
          else patchRef.current.set(it.id, patchOf(it));
          continue;
        }
        seenRef.current.add(it.id);
        queueRef.current.push(it);
        if (pausedRef.current && matchRef.current(it)) pendingRef.current++;
      }
      if (queueRef.current.length > MAX_KEPT) queueRef.current.splice(0, queueRef.current.length - MAX_KEPT);
      if (seenRef.current.size > 4000) seenRef.current = new Set(Array.from(seenRef.current).slice(-1000));
    });
    const timer = window.setInterval(() => {
      if (patchRef.current.size) {
        const patches = patchRef.current;
        patchRef.current = new Map();
        setEvents((prev) => prev.map((e) => (patches.has(e.id) ? { ...e, ...patches.get(e.id) } : e)));
      }
      if (pausedRef.current) {
        setPending(pendingRef.current);
        return;
      }
      const q = queueRef.current;
      if (!q.length) return;
      const batch = q.splice(0).reverse();
      // The /api/live seed can land after these were queued and already contain them.
      setEvents((prev) => {
        const have = new Set(prev.map((e) => e.id));
        return [...batch.filter((e) => !have.has(e.id)), ...prev].slice(0, MAX_KEPT);
      });
      setVersion((v) => v + 1);
    }, TICK_MS);
    return () => {
      off();
      window.clearInterval(timer);
    };
  }, []);

  useEffect(
    () =>
      liveConns.on((rows) => {
        if (pausedRef.current) {
          heldConnsRef.current = rows;
          return;
        }
        setConns(rows);
        setVersion((v) => v + 1);
      }),
    []
  );

  const resume = useCallback(() => {
    if (!pausedRef.current) return;
    pausedRef.current = false;
    pendingRef.current = 0;
    setPaused(false);
    setPending(0);
    if (heldConnsRef.current) {
      setConns(heldConnsRef.current);
      heldConnsRef.current = null;
      setVersion((v) => v + 1);
    }
  }, []);

  const onListScroll = (e: React.UIEvent<HTMLDivElement>) => {
    if (e.currentTarget.scrollTop > PAUSE_AT_PX) {
      if (!pausedRef.current) {
        pausedRef.current = true;
        setPaused(true);
      }
    } else {
      resume();
    }
  };

  // Smooth-scroll back up; reaching the top resumes via onListScroll.
  const jumpToTop = () => {
    for (const el of [desktopScrollRef.current, mobileRef.current]) el?.scrollTo({ top: 0, behavior: 'smooth' });
  };

  useEffect(() => {
    for (const el of [desktopScrollRef.current, mobileRef.current]) if (el) el.scrollTop = 0;
    resume();
  }, [mode, resume]);

  useEffect(
    () =>
      liveIpPatch.on(({ ip, ...patch }) => {
        setEvents((prev) => prev.map((e) => (e.remote_ip === ip ? { ...e, ...patch } : e)));
        setConns((prev) => prev.map((c) => (c.remote_ip === ip ? { ...c, ...patch } : c)));
      }),
    []
  );

  const shownEvents = useMemo(() => events.filter((e) => rowMatches(e, dir, q)).slice(0, 60), [events, dir, q]);
  const shownConns = useMemo(() => conns.filter((c) => rowMatches(c, dir, q)).slice(0, 40), [conns, dir, q]);
  const intentOf = (r: Row) => assessEvent(r);
  const hitsTag = (e: EventItem) =>
    (e.hits || 1) > 1 ? (
      <span className="ml-1.5 text-[var(--v-text-3)]" title={`10 分钟内合并的重复次数，最后一次 ${fmtShortTime(e.last_ts)}`}>
        ×{e.hits}
      </span>
    ) : null;

  const desktopRef = useRef<HTMLTableSectionElement>(null);
  useFlip(desktopRef, `${mode}:${version}:${dir}:${q}`, mode === 'conns' ? 420 : 260);
  useFlip(mobileRef, `${mode}:${version}:${dir}:${q}`, mode === 'conns' ? 420 : 260);

  const actionButtons = (ip: string, watched?: boolean, banned?: boolean, size = 'w-3.5 h-3.5') => (
    <div className="flex items-center gap-1">
      <button
        type="button"
        onClick={(ev) => {
          ev.stopPropagation();
          onToggleWatch(ip, !watched);
        }}
        className="p-1 cursor-pointer"
        title="切换重点追踪"
        aria-label="切换追踪"
      >
        <Star className={`${size} ${watched ? 'fill-amber-400 text-amber-400' : 'text-[var(--v-text-3)] hover:text-amber-400'}`} />
      </button>
      <button
        type="button"
        onClick={(ev) => {
          ev.stopPropagation();
          onBanToggle(ip, Boolean(banned));
        }}
        className="p-1 cursor-pointer"
        title={banned ? '从防火墙解封' : '一键写入防火墙拉黑'}
        aria-label="拉黑或解封"
      >
        {banned ? (
          <ShieldOff className={`${size} text-emerald-500 hover:opacity-80`} />
        ) : (
          <Ban className={`${size} text-[var(--v-text-3)] hover:text-rose-500`} />
        )}
      </button>
    </div>
  );

  return (
    <div className="v-card overflow-hidden flex flex-col">
      <div className="px-4 sm:px-5 py-3 border-b border-[var(--v-border)] flex flex-wrap items-center justify-between gap-2.5">
        <div className="v-seg" role="tablist" aria-label="实时视图切换">
          {(
            [
              ['events', '实时事件'],
              ['conns', '活跃连接'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={mode === id}
              className={`v-seg-btn ${mode === id ? 'is-active' : ''}`}
              onClick={() => onModeChange(id)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2 w-full sm:w-auto">
          <select className="v-input !py-1.5 !text-[12px] shrink-0" value={dir} onChange={(e) => setDir(e.target.value)}>
            <option value="all">全部方向</option>
            <option value="inbound_blocked">入站拦截</option>
            <option value="inbound_allowed">入站放行</option>
            <option value="outbound">内网出站</option>
            <option value="risky">中危及以上</option>
          </select>
          <div className="relative flex-1 sm:flex-none">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--v-text-3)]" />
            <input
              className="v-input !pl-8 !py-1.5 !text-[12px] w-full sm:w-52"
              placeholder="筛选 IP / 端口 / 国家"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        </div>
      </div>

      <div className="relative">
      {paused && (
        <button
          type="button"
          onClick={jumpToTop}
          className="absolute left-1/2 -translate-x-1/2 top-2 md:top-11 z-20 inline-flex items-center gap-1.5 pl-2.5 pr-3 py-1.5 rounded-full text-[12px] font-medium whitespace-nowrap shadow-lg border border-[var(--v-border-strong)] bg-[var(--v-surface-solid)] text-[var(--v-text)] hover:bg-[var(--v-surface-subtle)] cursor-pointer"
        >
          <ArrowUp className="w-3.5 h-3.5" />
          {mode === 'events'
            ? pending
              ? `${pending > 999 ? '999+' : pending} 条新事件 · 回到顶部继续`
              : '已暂停 · 回到顶部继续'
            : '已暂停刷新 · 回到顶部继续'}
        </button>
      )}

      {/* Phone: cards */}
      <div
        ref={mobileRef}
        onScroll={onListScroll}
        className="md:hidden max-h-[460px] overflow-y-auto overflow-x-hidden [overflow-anchor:none]"
      >
        {mode === 'events'
          ? shownEvents.slice(0, 40).map((e) => (
              <div key={e.id} data-flip={e.id} className="v-mobile-card flex items-start justify-between gap-2.5">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <DirectionChip direction={e.direction} compact />
                    <IntentBadge intent={intentOf(e)} />
                    <button type="button" onClick={() => onOpenIp(e.remote_ip)} className="font-mono font-semibold text-[13px] truncate text-left">
                      {e.remote_ip}
                    </button>
                    {e.is_banned && <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-rose-500/15 text-rose-500">已封禁</span>}
                  </div>
                  <div className="text-[11.5px] text-[var(--v-text-2)] truncate">
                    {e.country_name || '未知'} · {e.asn_org || e.proto}
                  </div>
                  <div className="text-[11px] font-mono text-[var(--v-text-3)] flex items-center justify-between gap-2">
                    <span className="truncate">
                      {e.local_host || e.local_ip}:{e.local_port} ↔ :{e.remote_port}
                    </span>
                    <span className="shrink-0">
                      {fmtShortTime(e.ts).slice(6)}
                      {hitsTag(e)}
                    </span>
                  </div>
                </div>
                <div className="shrink-0 pt-0.5">{actionButtons(e.remote_ip, e.is_watched, e.is_banned, 'w-4 h-4')}</div>
              </div>
            ))
          : shownConns.slice(0, 30).map((c) => (
              <div key={connKey(c)} data-flip={connKey(c)} className="v-mobile-card space-y-1" onClick={() => onOpenIp(c.remote_ip)}>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <DirectionChip direction={c.direction} compact />
                    <IntentBadge intent={intentOf(c)} />
                    <span className="font-mono font-semibold text-[13px] truncate">{c.remote_ip}</span>
                  </div>
                  <span className="font-mono text-[11.5px] shrink-0">
                    <span className="text-emerald-500">↓{fmtBps(c.rx_bps)}</span>{' '}
                    <span className="text-sky-500">↑{fmtBps(c.tx_bps)}</span>
                  </span>
                </div>
                <div className="flex items-center justify-between text-[11.5px] text-[var(--v-text-2)]">
                  <span className="truncate">
                    {c.country_name || '未知'} · {c.local_host || c.local_ip}
                  </span>
                  <span className="font-mono shrink-0">
                    {c.proto} :{c.remote_port}
                  </span>
                </div>
              </div>
            ))}
        {(mode === 'events' ? !shownEvents.length : !shownConns.length) && (
          <div className="text-center py-10 text-[var(--v-text-2)] text-[12.5px]">
            {mode === 'events' ? '暂无匹配的实时事件' : '暂无匹配的活跃连接'}
          </div>
        )}
      </div>

      {/* Tablet / desktop: table */}
      <div ref={desktopScrollRef} onScroll={onListScroll} className="hidden md:block overflow-auto max-h-[460px] v-live-scroll [overflow-anchor:none]">
        <table className="w-full v-table v-table-sticky">
          <thead>
            {mode === 'events' ? (
              <tr>
                <th>时间</th>
                <th>标注 / 行为评估</th>
                <th>外网 IP / 备注</th>
                <th>归属地 / 运营商</th>
                <th>协议</th>
                <th>连接端口</th>
                <th className="w-20">操作</th>
              </tr>
            ) : (
              <tr>
                <th>标注 / 行为评估</th>
                <th>外网 IP / 备注</th>
                <th>归属地 / 运营商</th>
                <th>内网设备</th>
                <th>协议 / 端口</th>
                <th>实时速率 (↓ / ↑)</th>
                <th>累计 (↓ / ↑)</th>
                <th className="w-20">操作</th>
              </tr>
            )}
          </thead>
          <tbody ref={desktopRef}>
            {mode === 'events'
              ? shownEvents.map((e) => (
                  <tr key={e.id} data-flip={e.id}>
                    <td className="font-mono text-[var(--v-text-2)] whitespace-nowrap">
                      {fmtShortTime(e.ts)}
                      {hitsTag(e)}
                    </td>
                    <td>
                      <div className="flex items-center gap-1.5 whitespace-nowrap">
                        <DirectionChip direction={e.direction} compact />
                        <IntentBadge intent={intentOf(e)} />
                      </div>
                    </td>
                    <td>
                      <button type="button" onClick={() => onOpenIp(e.remote_ip)} className="font-mono font-semibold hover:underline cursor-pointer text-left">
                        {e.remote_ip}
                      </button>
                      {e.is_banned && (
                        <span className="ml-1.5 px-1.5 py-0.5 rounded text-[10.5px] font-semibold bg-rose-500/15 text-rose-500">已封禁</span>
                      )}
                      {e.alias && <span className="ml-1.5 text-[11.5px] text-[var(--v-text-2)]">{e.alias}</span>}
                    </td>
                    <td>
                      <span>{e.country_name || '未知'}</span>{' '}
                      <span className="text-[11.5px] text-[var(--v-text-2)]">{(e.asn_org || '').slice(0, 22)}</span>
                    </td>
                    <td className="font-mono text-[var(--v-text-2)]">{e.proto}</td>
                    <td className="font-mono text-[12px]">
                      {e.local_host || e.local_ip}:{e.local_port} ↔ :{e.remote_port}
                    </td>
                    <td>{actionButtons(e.remote_ip, e.is_watched, e.is_banned)}</td>
                  </tr>
                ))
              : shownConns.map((c) => (
                  <tr key={connKey(c)} data-flip={connKey(c)}>
                    <td>
                      <div className="flex items-center gap-1.5 whitespace-nowrap">
                        <DirectionChip direction={c.direction} compact />
                        <IntentBadge intent={intentOf(c)} />
                      </div>
                    </td>
                    <td>
                      <button type="button" onClick={() => onOpenIp(c.remote_ip)} className="font-mono font-semibold hover:underline cursor-pointer">
                        {c.remote_ip}
                      </button>
                      {c.alias && <span className="ml-1.5 text-[11.5px] text-[var(--v-text-2)]">{c.alias}</span>}
                    </td>
                    <td>
                      <span>{c.country_name || '未知'}</span>{' '}
                      <span className="text-[11.5px] text-[var(--v-text-2)]">{(c.asn_org || '').slice(0, 18)}</span>
                    </td>
                    <td className="font-mono text-[12px]">{c.local_host || c.local_ip}</td>
                    <td className="font-mono text-[var(--v-text-2)]">
                      {c.proto} :{c.remote_port}
                    </td>
                    <td className="font-mono text-[12px]">
                      <span className="text-emerald-500">{fmtBps(c.rx_bps)}</span>
                      <span className="text-[var(--v-text-3)]"> / </span>
                      <span className="text-sky-500">{fmtBps(c.tx_bps)}</span>
                    </td>
                    <td className="font-mono text-[12px] text-[var(--v-text-2)]">
                      {fmtBytes(c.bytes_in)} / {fmtBytes(c.bytes_out)}
                    </td>
                    <td>{actionButtons(c.remote_ip, c.is_watched, c.is_banned)}</td>
                  </tr>
                ))}
            {(mode === 'events' ? !shownEvents.length : !shownConns.length) && (
              <tr>
                <td colSpan={8} className="text-center py-10 text-[var(--v-text-2)]">
                  {mode === 'events' ? '暂无匹配的实时事件' : '暂无匹配的活跃连接'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      </div>
    </div>
  );
};
