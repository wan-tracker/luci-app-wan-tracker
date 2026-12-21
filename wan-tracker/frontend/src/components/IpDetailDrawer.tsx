import React, { useEffect, useRef, useState } from 'react';
import { Button, Chip, Drawer, Input, TextArea } from '@heroui/react';
import { Ban, ChevronLeft, ChevronRight, Copy, Globe, RotateCw, Save, ShieldAlert, ShieldOff, Sparkles, Star, X } from 'lucide-react';
import type { Direction, EventItem, IpDetailResponse, IpProfile } from '../types';
import { apiFetch, CAT_MAP, CATEGORIES, DIRECTION_META, errText, fmtBps, fmtBytes, fmtClock, fmtShortTime, fmtTime, unban } from '../utils';
import { assessEvent, riskRank, THREAT_LABEL, type Intent, type Risk } from '../intent';
import { IntentBadge, RISK_LABEL } from './IntentBadge';

interface Props {
  ip: string | null;
  onClose: () => void;
  onUpdated: () => void;
  onToast: (msg: string) => void;
  aiReady: boolean;
}

export const DirectionChip: React.FC<{ direction: Direction; compact?: boolean }> = ({ direction, compact }) => {
  const meta = DIRECTION_META[direction] || DIRECTION_META.outbound;
  return (
    <Chip size="sm" variant="soft" color={meta.color} className="font-medium">
      <span className={`w-1.5 h-1.5 rounded-full ${meta.dotClass} mr-1 inline-block`} />
      {compact ? meta.short : meta.label}
    </Chip>
  );
};

export const CategoryChip: React.FC<{ category?: string }> = ({ category }) => {
  const c = CAT_MAP[category || 'uncategorized'] || CAT_MAP.uncategorized;
  return (
    <Chip size="sm" variant="soft" color={c.chipColor} className="font-medium">
      {c.label}
    </Chip>
  );
};

type Tab = 'overview' | 'history' | 'profile';

const RISK_TONE: Record<Risk, { bar: string; tint: string; text: string }> = {
  info: { bar: 'bg-[var(--v-text-3)]', tint: 'bg-[var(--v-surface-subtle)]', text: 'text-[var(--v-text-2)]' },
  low: { bar: 'bg-sky-500', tint: 'bg-sky-500/[0.06]', text: 'text-sky-500' },
  mid: { bar: 'bg-amber-500', tint: 'bg-amber-500/[0.07]', text: 'text-amber-500' },
  high: { bar: 'bg-rose-500', tint: 'bg-rose-500/[0.08]', text: 'text-rose-500' },
};

const DIR_BAR: Record<Direction, string> = {
  inbound_blocked: 'bg-rose-500',
  inbound_allowed: 'bg-emerald-500',
  outbound: 'bg-sky-500',
};

const WEEKDAY = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function fmtAgo(ts: number) {
  const s = Date.now() / 1000 - ts;
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}

// navigator.clipboard needs a secure context; the dashboard is served over plain http on the LAN.
function copyText(text: string) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  document.execCommand('copy');
  ta.remove();
  return Promise.resolve();
}

const RiskMeter: React.FC<{ risk: Risk }> = ({ risk }) => (
  <span className="inline-flex items-end gap-[3px]" aria-hidden>
    {[0, 1, 2, 3].map((i) => (
      <span
        key={i}
        className={`w-[4px] rounded-[1.5px] ${i <= riskRank(risk) ? RISK_TONE[risk].bar : 'bg-[var(--v-border-strong)]'}`}
        style={{ height: 5 + i * 3 }}
      />
    ))}
  </span>
);

const SectionTitle: React.FC<{ title: string; count?: number; right?: React.ReactNode }> = ({ title, count, right }) => (
  <div className="flex items-center justify-between gap-3 mb-2">
    <h4 className="text-[12.5px] font-semibold">
      {title}
      {count !== undefined && <span className="ml-1.5 font-mono font-normal text-[var(--v-text-3)]">{count}</span>}
    </h4>
    {right}
  </div>
);

/** List row ending in a small proportional bar. */
const BarRow: React.FC<{ pct: number; tone: string; children: React.ReactNode; title?: string }> = ({ pct, tone, children, title }) => (
  <div className="flex items-center gap-2 py-[7px] text-[12px] min-w-0 border-b border-[var(--v-border)] last:border-b-0" title={title}>
    {children}
    <span className="w-12 h-1 rounded-full bg-[var(--v-border)] overflow-hidden shrink-0">
      <span className={`block h-full rounded-full ${tone}`} style={{ width: `${Math.max(6, Math.min(100, pct))}%` }} />
    </span>
  </div>
);

const FieldLabel: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <label className="block text-[12px] font-medium text-[var(--v-text-2)] mb-1.5">{children}</label>
);

const formOf = (p: IpProfile) => ({ alias: p.alias || '', category: p.category || 'uncategorized', tags: p.tags || [], notes: p.notes || '' });

export const IpDetailDrawer: React.FC<Props> = ({ ip, onClose, onUpdated, onToast, aiReady }) => {
  const [detail, setDetail] = useState<IpDetailResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [tab, setTab] = useState<Tab>('overview');
  const [evDir, setEvDir] = useState<string>('all');
  const [evPage, setEvPage] = useState(1);
  const [showAllPorts, setShowAllPorts] = useState(false);

  // Profile form: filled once per opened IP so paging the timeline never wipes unsaved edits.
  const formFor = useRef<string | null>(null);
  const [alias, setAlias] = useState('');
  const [category, setCategory] = useState('uncategorized');
  const [tags, setTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [isWatched, setIsWatched] = useState(false);
  const [banHours, setBanHours] = useState(0);
  const [banning, setBanning] = useState(false);
  // AI reading, keyed by IP so a late answer never shows up under another address.
  const [ai, setAi] = useState<{ ip: string; loading: boolean; text?: string; err?: string; meta?: string } | null>(null);

  const load = async (targetIp: string, dir: string, page: number) => {
    setLoading(true);
    try {
      const data = await apiFetch<IpDetailResponse>(
        `/api/ips/${encodeURIComponent(targetIp)}?direction=${encodeURIComponent(dir)}&page=${page}&page_size=40`
      );
      setDetail(data);
      setIsWatched(Boolean(data.profile.is_watched));
      if (formFor.current !== targetIp) {
        const f = formOf(data.profile);
        setAlias(f.alias);
        setCategory(f.category);
        setTags(f.tags);
        setNotes(f.notes);
        setTagDraft('');
        formFor.current = targetIp;
      }
    } catch {
      onToast('加载 IP 详情失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!ip) {
      // Closed: reset view state so the next IP opens clean.
      setTab('overview');
      setEvDir('all');
      setEvPage(1);
      setShowAllPorts(false);
      formFor.current = null;
      return;
    }
    load(ip, evDir, evPage);
  }, [ip, evDir, evPage]); // eslint-disable-line react-hooks/exhaustive-deps

  const p = detail && ip && detail.profile.ip === ip ? detail.profile : null;
  const saved = p ? formOf(p) : null;
  const dirty =
    !!saved &&
    (alias !== saved.alias || category !== saved.category || notes !== saved.notes || tags.join('\u0001') !== saved.tags.join('\u0001'));

  const addTag = () => {
    const t = tagDraft.trim();
    if (t && !tags.includes(t)) setTags([...tags, t]);
    setTagDraft('');
  };

  const handleSave = async () => {
    if (!ip) return;
    setSaving(true);
    try {
      await apiFetch(`/api/ips/${encodeURIComponent(ip)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alias, category, tags, notes }),
      });
      onToast(`已保存 ${ip} 的归类与备注`);
      onUpdated();
      formFor.current = null;
      load(ip, evDir, evPage);
    } catch {
      onToast('保存失败');
    } finally {
      setSaving(false);
    }
  };

  const toggleWatch = async () => {
    if (!ip) return;
    const next = !isWatched;
    setIsWatched(next);
    try {
      await apiFetch(`/api/ips/${encodeURIComponent(ip)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_watched: next }),
      });
      onToast(next ? '已加入重点追踪，再出现时会提醒' : '已取消重点追踪');
      onUpdated();
    } catch {
      setIsWatched(!next);
      onToast('操作失败');
    }
  };

  const handleBanToggle = async () => {
    if (!ip || !p) return;
    setBanning(true);
    try {
      if (p.is_banned) {
        const cover = await unban(ip);
        onToast(cover ? `已移除单 IP 规则，仍受网段 ${cover} 封禁` : `已从防火墙解封 ${ip}`);
      } else {
        await apiFetch('/api/bans', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ip,
            reason: alias ? `手动拉黑 (${alias})` : '详情页一键拉黑',
            duration_hours: banHours,
            source: 'manual',
          }),
        });
        onToast(`已写入防火墙拉黑 ${ip}`);
      }
      onUpdated();
      load(ip, evDir, evPage);
    } catch (err) {
      onToast(errText(err, '防火墙操作失败'));
    } finally {
      setBanning(false);
    }
  };

  // ---- Verdict: per-port intent; the worst one (with scan/blocklist context) is the headline ----
  const portStats = (p && detail?.port_stats) || [];
  // Outbound rows and blocked stragglers (reply) carry the remote service port.
  const portIntent = (ps: { port: number; proto: string; direction: Direction; reply?: boolean }, withContext = false) =>
    assessEvent({
      direction: ps.direction,
      proto: ps.proto,
      local_port: ps.direction === 'outbound' || ps.reply ? 0 : ps.port,
      remote_port: ps.direction === 'outbound' || ps.reply ? ps.port : 0,
      reply: ps.reply,
      asn_org: p?.asn_org,
      ...(withContext ? { threats: detail?.threats, scan_ports: detail?.scan_ports } : {}),
    });
  const hasReply = portStats.some((ps) => ps.reply);
  const found = portStats
    .filter((ps) => !ps.reply)
    .map((ps) => ({ ps, it: portIntent(ps, true) }))
    .filter((x): x is { ps: (typeof portStats)[number]; it: Intent } => !!x.it)
    .sort((a, b) => riskRank(b.it.risk) - riskRank(a.it.risk) || b.ps.cnt - a.ps.cnt)[0]?.it;
  const verdict: Intent | null = p
    ? found ||
      (p.outbound_count > 0
        ? {
            label: '未见异常',
            detail: `只有你这边主动访问过它（出站）${
              hasReply ? '；被拦下的入站都是这些连接断开后才到的残包，不是它在探测你' : ''
            }，没有可疑的入站行为。`,
            risk: 'info',
          }
        : { label: '记录不足', detail: '目前没有足够的访问记录来判断它的行为。', risk: 'info' })
    : null;

  const maxPortCnt = Math.max(1, ...portStats.map((x) => x.cnt));
  const hosts = (p && detail?.local_hosts) || [];
  const maxHostCnt = Math.max(1, ...hosts.map((x) => x.cnt));
  const active = (p && detail?.active_connections) || [];
  const totalPages = detail ? Math.max(1, Math.ceil(detail.events_total / detail.events_page_size)) : 1;

  // ---- Timeline grouped by day ----
  const dayGroups: { key: string; label: string; items: EventItem[] }[] = [];
  for (const ev of (p && detail?.events) || []) {
    const d = new Date(ev.ts * 1000);
    const key = fmtShortTime(ev.ts).slice(0, 5);
    const last = dayGroups[dayGroups.length - 1];
    if (last && last.key === key) last.items.push(ev);
    else dayGroups.push({ key, label: `${key} ${WEEKDAY[d.getDay()]}`, items: [ev] });
  }
  const pathEl = (ev: EventItem) => {
    const local = `${ev.local_host || ev.local_ip}:${ev.local_port}`;
    return (
      <>
        <span className="text-[var(--v-text-3)]">{ev.proto} </span>
        {ev.direction === 'outbound' ? `${local} → :${ev.remote_port}` : `:${ev.remote_port} → ${local}`}
      </>
    );
  };

  const tone = verdict ? RISK_TONE[verdict.risk] : RISK_TONE.info;

  const aiHere = ai && ai.ip === ip ? ai : null;
  const askAi = async () => {
    if (!ip) return;
    const target = ip;
    setAi({ ip: target, loading: true });
    try {
      const r = await apiFetch<{ text: string; model: string; ms: number }>('/api/ai/ip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: target, verdict: verdict ? `${verdict.label}（${RISK_LABEL[verdict.risk]}）：${verdict.detail}` : '' }),
      });
      setAi({ ip: target, loading: false, text: r.text, meta: `${r.model} · ${(r.ms / 1000).toFixed(1)} 秒` });
    } catch (e) {
      setAi({ ip: target, loading: false, err: errText(e, 'AI 分析失败') });
    }
  };

  return (
    <Drawer isOpen={Boolean(ip)} onOpenChange={(open) => { if (!open) onClose(); }}>
      <Drawer.Backdrop className="bg-black/60 backdrop-blur-[2px]">
        <Drawer.Content placement="right">
          {/* HeroUI pins the right-hand dialog to 24rem; the width has to be overridden on the dialog itself. */}
          <Drawer.Dialog className="h-full flex flex-col !p-0 !w-full sm:!w-[660px] lg:!w-[820px] !max-w-full bg-[var(--v-surface-solid)] border-l border-[var(--v-border)]">
            <Drawer.CloseTrigger />

            {/* ---------- Header: identity, status, actions, tabs ---------- */}
            <Drawer.Header className="shrink-0 border-b border-[var(--v-border)] px-4 sm:px-7 pt-4 sm:pt-5 pb-3 !m-0">
              <div className="pr-10 flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
                <Drawer.Heading className="font-mono text-[18px] sm:text-[21px] font-semibold tracking-tight break-all leading-tight">
                  {ip || ''}
                </Drawer.Heading>
                <button
                  type="button"
                  aria-label="复制 IP"
                  title="复制 IP"
                  className="p-1 rounded-md text-[var(--v-text-3)] hover:text-[var(--v-text)] hover:bg-[var(--v-surface-subtle)] cursor-pointer"
                  onClick={() => ip && copyText(ip).then(() => onToast(`已复制 ${ip}`))}
                >
                  <Copy className="w-3.5 h-3.5" />
                </button>
                {p && <CategoryChip category={p.category} />}
                {p?.is_banned && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-rose-500/15 text-rose-500">
                    <Ban className="w-3 h-3" />
                    已拉黑
                  </span>
                )}
                {p && p.live_rx_bps + p.live_tx_bps > 0 && (
                  <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-mono font-semibold bg-emerald-500/12 text-emerald-500">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                    {fmtBps(p.live_rx_bps + p.live_tx_bps)}
                  </span>
                )}
              </div>

              {p && (
                <div className="mt-1 flex items-center gap-1.5 text-[12.5px] text-[var(--v-text-2)] min-w-0">
                  <Globe className="w-3.5 h-3.5 shrink-0" />
                  <span className="shrink-0">{p.country_name || '未知'}</span>
                  {p.asn > 0 && <span className="font-mono text-[var(--v-text-3)] shrink-0">AS{p.asn}</span>}
                  {p.asn_org && (
                    <span className="truncate" title={p.asn_org}>
                      {p.asn_org}
                    </span>
                  )}
                  {p.alias && <span className="shrink-0 text-[var(--v-text)]">· {p.alias}</span>}
                </div>
              )}

              <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2.5">
                <div className="v-seg w-full sm:w-auto" role="tablist" aria-label="详情分页">
                  {(
                    [
                      ['overview', '概览'],
                      ['history', '访问记录'],
                      ['profile', '归类备注'],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      aria-selected={tab === id}
                      className={`v-seg-btn flex-1 sm:flex-none justify-center ${tab === id ? 'is-active' : ''}`}
                      onClick={() => setTab(id)}
                    >
                      {label}
                      {id === 'profile' && dirty && <span className="ml-1.5 w-1.5 h-1.5 rounded-full bg-amber-500" />}
                    </button>
                  ))}
                </div>

                {p && (
                  <div className="flex items-center gap-2 w-full sm:w-auto">
                    <button
                      type="button"
                      onClick={toggleWatch}
                      aria-pressed={isWatched}
                      className={`h-8 px-3 inline-flex items-center gap-1.5 rounded-lg border text-[12.5px] font-medium cursor-pointer transition-colors ${
                        isWatched
                          ? 'border-amber-500/40 bg-amber-500/10 text-amber-500'
                          : 'border-[var(--v-border-strong)] text-[var(--v-text-2)] hover:text-[var(--v-text)]'
                      }`}
                    >
                      <Star className={`w-3.5 h-3.5 ${isWatched ? 'fill-amber-500' : ''}`} />
                      {isWatched ? '追踪中' : '重点追踪'}
                    </button>
                    {p.ban_network ? (
                      <span className="text-[12px] text-rose-500 break-all">
                        由 <strong className="font-mono">{p.ban_network}</strong> 封禁，请在防火墙黑名单解封网段
                      </span>
                    ) : p.is_banned ? (
                      <button
                        type="button"
                        disabled={banning}
                        onClick={handleBanToggle}
                        className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg border border-[var(--v-border-strong)] text-[12.5px] font-medium text-[var(--v-text)] hover:bg-[var(--v-surface-subtle)] cursor-pointer disabled:opacity-50"
                      >
                        <ShieldOff className="w-3.5 h-3.5 text-emerald-500" />
                        解除拉黑
                      </button>
                    ) : (
                      <div className="h-8 flex flex-1 sm:flex-none items-stretch rounded-lg overflow-hidden border border-rose-500/50">
                        <select
                          aria-label="封禁时长"
                          className="bg-transparent pl-2.5 pr-1 text-[12px] text-[var(--v-text-2)] outline-none cursor-pointer flex-1 sm:flex-none"
                          value={banHours}
                          onChange={(e) => setBanHours(Number(e.target.value))}
                        >
                          <option value={0}>永久</option>
                          <option value={1}>1 小时</option>
                          <option value={24}>24 小时</option>
                          <option value={168}>7 天</option>
                        </select>
                        <button
                          type="button"
                          disabled={banning}
                          onClick={handleBanToggle}
                          className="px-3 inline-flex items-center gap-1.5 bg-rose-500 hover:bg-rose-600 text-white text-[12.5px] font-semibold cursor-pointer disabled:opacity-50"
                        >
                          <Ban className="w-3.5 h-3.5" />
                          拉黑
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </Drawer.Header>

            <Drawer.Body className="flex-1 overflow-y-auto px-4 sm:px-7 py-5 !m-0">
              {!p ? (
                <div className="py-24 text-center text-[13px] text-[var(--v-text-2)]">{loading ? '加载中…' : '没有这个 IP 的记录'}</div>
              ) : tab === 'overview' ? (
                <div className="space-y-6">
                  {/* Verdict */}
                  {verdict && (
                    <section className={`relative rounded-xl border border-[var(--v-border)] overflow-hidden ${tone.tint}`}>
                      <span className={`absolute left-0 inset-y-0 w-[3px] ${tone.bar}`} />
                      <div className="pl-5 pr-4 py-4">
                        <div className="flex items-center justify-between gap-3">
                          <span className="text-[11.5px] font-medium tracking-wide text-[var(--v-text-3)]">行为研判</span>
                          <span className={`inline-flex items-center gap-2 text-[12px] font-semibold ${tone.text}`}>
                            <RiskMeter risk={verdict.risk} />
                            {RISK_LABEL[verdict.risk]}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                          <h3 className="text-[19px] font-semibold tracking-tight">{verdict.label}</h3>
                          {verdict.meta && <span className="font-mono text-[12.5px] text-[var(--v-text-2)]">{verdict.meta}</span>}
                        </div>
                        <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--v-text-2)]">{verdict.detail}</p>
                        {!!detail?.threats?.length && (
                          <div className="mt-3 flex flex-wrap gap-1.5">
                            {detail.threats.map((k) => (
                              <span
                                key={k}
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-rose-500/12 text-rose-500"
                              >
                                <ShieldAlert className="w-3 h-3" />
                                {THREAT_LABEL[k] || k}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    </section>
                  )}

                  {/* AI reading (on demand) */}
                  {aiReady && (
                    <section className="rounded-xl border border-[var(--v-border)] px-4 py-3.5">
                      <div className="flex items-center justify-between gap-3">
                        <span className="inline-flex items-center gap-1.5 text-[11.5px] font-medium tracking-wide text-[var(--v-text-3)]">
                          <Sparkles className="w-3.5 h-3.5 text-violet-500" />
                          AI 解读
                        </span>
                        <button
                          type="button"
                          disabled={aiHere?.loading}
                          onClick={askAi}
                          className="h-7 px-2.5 inline-flex items-center gap-1.5 rounded-lg border border-[var(--v-border-strong)] text-[12px] font-medium text-[var(--v-text-2)] hover:text-[var(--v-text)] hover:bg-[var(--v-surface-subtle)] cursor-pointer disabled:opacity-50 disabled:cursor-default"
                        >
                          {aiHere?.text || aiHere?.err ? <RotateCw className="w-3 h-3" /> : <Sparkles className="w-3 h-3" />}
                          {aiHere?.loading ? '分析中…' : aiHere?.text || aiHere?.err ? '重新分析' : '让 AI 看看'}
                        </button>
                      </div>
                      {aiHere?.text ? (
                        <>
                          <p className="mt-2.5 text-[13px] leading-relaxed whitespace-pre-wrap">{aiHere.text}</p>
                          <div className="mt-2 text-[11px] font-mono text-[var(--v-text-3)]">{aiHere.meta}</div>
                        </>
                      ) : aiHere?.err ? (
                        <p className="mt-2 text-[12.5px] text-rose-500 break-words">{aiHere.err}</p>
                      ) : (
                        <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--v-text-3)]">
                          {aiHere?.loading
                            ? '已把这个 IP 的统计和最近 40 条记录发给模型，通常要几秒到几十秒…'
                            : '把这个 IP 的统计和最近 40 条记录发给你配置的模型，让它说说这是谁、在干什么、要不要管。你家的公网地址不会发出去。'}
                        </p>
                      )}
                    </section>
                  )}

                  {/* Metrics */}
                  <section>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-px rounded-xl overflow-hidden border border-[var(--v-border)] bg-[var(--v-border)]">
                      {(
                        [
                          ['入站拦截', p.inbound_blocked_count, 'text-rose-500', 'bg-rose-500'],
                          ['入站放行', p.inbound_allowed_count, 'text-emerald-500', 'bg-emerald-500'],
                          ['内网出站', p.outbound_count, 'text-sky-500', 'bg-sky-500'],
                        ] as const
                      ).map(([label, v, text, dot]) => (
                        <div key={label} className="bg-[var(--v-surface-solid)] px-4 py-3">
                          <div className="flex items-center gap-1.5 text-[11.5px] text-[var(--v-text-2)]">
                            <span className={`w-1.5 h-1.5 rounded-full ${dot}`} />
                            {label}
                          </div>
                          <div className={`mt-1 text-[20px] font-semibold font-mono leading-tight ${v ? text : 'text-[var(--v-text-3)]'}`}>
                            {v.toLocaleString()}
                          </div>
                        </div>
                      ))}
                      <div className="bg-[var(--v-surface-solid)] px-4 py-3">
                        <div className="text-[11.5px] text-[var(--v-text-2)]">累计流量</div>
                        <div className="mt-1 font-mono text-[12.5px] leading-[1.35]">
                          <div>
                            <span className="text-[var(--v-text-3)]">↓ </span>
                            <span className="text-emerald-500 font-semibold">{fmtBytes(p.bytes_in)}</span>
                          </div>
                          <div>
                            <span className="text-[var(--v-text-3)]">↑ </span>
                            <span className="text-sky-500 font-semibold">{fmtBytes(p.bytes_out)}</span>
                          </div>
                        </div>
                      </div>
                    </div>
                    <div className="mt-2 text-[11.5px] text-[var(--v-text-3)] font-mono flex flex-wrap gap-x-4 gap-y-0.5">
                      <span title={fmtTime(p.last_seen)}>最近活动 {fmtAgo(p.last_seen)}</span>
                      <span>首次出现 {fmtTime(p.first_seen)}</span>
                    </div>
                  </section>

                  {/* Ports & devices */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-6">
                    <section className="min-w-0">
                      <SectionTitle
                        title="涉及端口"
                        count={portStats.length}
                        right={
                          portStats.length > 8 && (
                            <button
                              type="button"
                              className="text-[11.5px] text-[var(--v-text-2)] hover:text-[var(--v-text)] cursor-pointer"
                              onClick={() => setShowAllPorts((v) => !v)}
                            >
                              {showAllPorts ? '收起' : `全部 ${portStats.length}`}
                            </button>
                          )
                        }
                      />
                      {portStats.length ? (
                        <div>
                          {(showAllPorts ? portStats : portStats.slice(0, 8)).map((ps, i) => (
                            <BarRow key={i} pct={(ps.cnt / maxPortCnt) * 100} tone={DIR_BAR[ps.direction]} title={ps.reply ? `对方 :${ps.port} 发来的残包（落在本机的临时端口上）` : DIRECTION_META[ps.direction]?.label}>
                              <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${DIRECTION_META[ps.direction]?.dotClass}`} />
                              <span className="font-mono font-semibold w-[84px] shrink-0">
                                {ps.port || '—'}
                                <span className="font-normal text-[var(--v-text-3)]">/{ps.proto}</span>
                              </span>
                              <span className="min-w-0 truncate">
                                <IntentBadge intent={portIntent(ps)} />
                              </span>
                              <span className="ml-auto font-mono text-[var(--v-text-2)] shrink-0">{ps.cnt.toLocaleString()}</span>
                            </BarRow>
                          ))}
                        </div>
                      ) : (
                        <p className="text-[12px] text-[var(--v-text-3)]">暂无端口记录</p>
                      )}
                    </section>

                    <section className="min-w-0">
                      <SectionTitle title="交互过的内网设备" count={hosts.length} />
                      {hosts.length ? (
                        <div>
                          {hosts.map((lh) => (
                            <BarRow key={lh.local_ip} pct={(lh.cnt / maxHostCnt) * 100} tone="bg-[var(--v-text-3)]">
                              <span className="font-medium truncate min-w-0">{lh.local_host || lh.local_ip}</span>
                              {lh.local_host && (
                                <span className="font-mono text-[11px] text-[var(--v-text-3)] truncate min-w-0">{lh.local_ip}</span>
                              )}
                              <span className="ml-auto font-mono text-[var(--v-text-2)] shrink-0">{lh.cnt.toLocaleString()}</span>
                            </BarRow>
                          ))}
                        </div>
                      ) : (
                        <p className="text-[12px] text-[var(--v-text-3)]">暂无交互记录</p>
                      )}
                    </section>
                  </div>

                  {/* Live connections */}
                  {active.length > 0 && (
                    <section>
                      <SectionTitle title="当前活跃连接" count={active.length} />
                      <div className="rounded-xl border border-[var(--v-border)] divide-y divide-[var(--v-border)]">
                        {active.slice(0, 12).map((c, i) => (
                          <div key={i} className="px-3.5 py-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]">
                            <span className={`w-1.5 h-1.5 rounded-full ${DIRECTION_META[c.direction]?.dotClass}`} />
                            <span className="font-mono text-[var(--v-text-2)] w-9">{c.proto}</span>
                            <span className="font-mono min-w-0 truncate">
                              {c.direction === 'outbound'
                                ? `${c.local_host || c.local_ip}:${c.local_port} → :${c.remote_port}`
                                : `:${c.remote_port} → ${c.local_host || c.local_ip}:${c.local_port}`}
                            </span>
                            <span className="ml-auto font-mono text-[11.5px]">
                              <span className="text-emerald-500">↓{fmtBps(c.rx_bps)}</span>{' '}
                              <span className="text-sky-500">↑{fmtBps(c.tx_bps)}</span>
                            </span>
                            {c.state && <span className="font-mono text-[10.5px] text-[var(--v-text-3)]">{c.state}</span>}
                          </div>
                        ))}
                      </div>
                    </section>
                  )}
                </div>
              ) : tab === 'history' ? (
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2.5 mb-3">
                    <div className="v-seg" role="tablist" aria-label="方向筛选">
                      {(
                        [
                          ['all', '全部'],
                          ['inbound_blocked', '入站拦截'],
                          ['inbound_allowed', '入站放行'],
                          ['outbound', '出站'],
                        ] as const
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          type="button"
                          role="tab"
                          aria-selected={evDir === id}
                          className={`v-seg-btn !px-2.5 ${evDir === id ? 'is-active' : ''}`}
                          onClick={() => {
                            setEvDir(id);
                            setEvPage(1);
                          }}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    <span className="text-[11.5px] font-mono text-[var(--v-text-3)]">共 {detail?.events_total ?? 0} 行 · 10 分钟内的重复已合并</span>
                  </div>

                  <div className={loading ? 'opacity-60 transition-opacity' : ''}>
                    {dayGroups.length ? (
                      dayGroups.map((g) => (
                        <div key={g.key}>
                          <div className="sticky -top-5 z-[1] -mx-1 px-1 py-1.5 bg-[var(--v-surface-solid)] text-[11.5px] font-semibold text-[var(--v-text-2)]">
                            {g.label}
                          </div>
                          <ol className="ml-[3px] border-l border-[var(--v-border)] mb-2">
                            {g.items.map((ev) => {
                              const meta = DIRECTION_META[ev.direction] || DIRECTION_META.outbound;
                              return (
                                <li key={ev.id} className="relative pl-4 py-[7px]">
                                  <span
                                    className={`absolute -left-[4px] top-[13px] w-[7px] h-[7px] rounded-full ring-2 ring-[var(--v-surface-solid)] ${meta.dotClass}`}
                                  />
                                  <div className="flex items-center gap-x-2.5 text-[12px] min-w-0">
                                    <span className="font-mono text-[var(--v-text-2)] w-[58px] shrink-0">{fmtClock(ev.ts)}</span>
                                    <span className="text-[11.5px] text-[var(--v-text-3)] w-[52px] shrink-0">{meta.short}</span>
                                    <span className="shrink-0">
                                      <IntentBadge intent={assessEvent({ ...ev, asn_org: ev.asn_org || p.asn_org })} />
                                    </span>
                                    <span className="hidden sm:block font-mono min-w-0 truncate">{pathEl(ev)}</span>
                                    {(ev.hits || 1) > 1 && (
                                      <span
                                        className="ml-auto pl-1 font-mono text-[11.5px] text-[var(--v-text-2)] shrink-0"
                                        title={`10 分钟内合并 ${ev.hits} 次，最后一次 ${fmtClock(ev.last_ts)}`}
                                      >
                                        ×{ev.hits}
                                      </span>
                                    )}
                                  </div>
                                  <div className="sm:hidden mt-0.5 font-mono text-[11.5px] truncate">{pathEl(ev)}</div>
                                </li>
                              );
                            })}
                          </ol>
                        </div>
                      ))
                    ) : (
                      <p className="py-16 text-center text-[12.5px] text-[var(--v-text-3)]">{loading ? '加载中…' : '没有符合条件的访问记录'}</p>
                    )}
                  </div>

                  {totalPages > 1 && (
                    <div className="mt-3 pt-3 border-t border-[var(--v-border)] flex items-center justify-between text-[12px] text-[var(--v-text-2)]">
                      <span className="font-mono">
                        {evPage} / {totalPages}
                      </span>
                      <div className="flex gap-1.5">
                        <Button size="sm" variant="secondary" isIconOnly aria-label="上一页" isDisabled={evPage <= 1} onPress={() => setEvPage((x) => Math.max(1, x - 1))}>
                          <ChevronLeft className="w-4 h-4" />
                        </Button>
                        <Button size="sm" variant="secondary" isIconOnly aria-label="下一页" isDisabled={evPage >= totalPages} onPress={() => setEvPage((x) => x + 1)}>
                          <ChevronRight className="w-4 h-4" />
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="space-y-5 max-w-[620px]">
                  <div>
                    <FieldLabel>备注名</FieldLabel>
                    <Input
                      aria-label="备注名"
                      value={alias}
                      onChange={(e) => setAlias(e.target.value)}
                      placeholder="如：公司出口 / 自己手机 / 恶意扫描器"
                      className="w-full"
                    />
                  </div>

                  <div>
                    <FieldLabel>分类</FieldLabel>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                      {CATEGORIES.map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          aria-pressed={category === c.id}
                          onClick={() => setCategory(c.id)}
                          className={`h-9 px-3 flex items-center gap-2 rounded-lg border text-[12.5px] font-medium cursor-pointer transition-colors ${
                            category === c.id
                              ? 'border-[var(--v-text)] bg-[var(--v-surface-subtle)] text-[var(--v-text)]'
                              : 'border-[var(--v-border)] text-[var(--v-text-2)] hover:text-[var(--v-text)] hover:border-[var(--v-border-strong)]'
                          }`}
                        >
                          <span className="w-2 h-2 rounded-full shrink-0" style={{ background: c.color }} />
                          <span className="truncate">{c.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <FieldLabel>标签</FieldLabel>
                    <div className="min-h-9 flex flex-wrap items-center gap-1.5 rounded-lg border border-[var(--v-border)] bg-[var(--v-surface-subtle)] px-2 py-1.5 focus-within:border-[var(--v-border-strong)]">
                      {tags.map((t) => (
                        <span key={t} className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-md text-[12px] bg-[var(--v-surface-solid)] border border-[var(--v-border)]">
                          {t}
                          <button
                            type="button"
                            aria-label={`删除标签 ${t}`}
                            onClick={() => setTags(tags.filter((x) => x !== t))}
                            className="p-0.5 rounded text-[var(--v-text-3)] hover:text-[var(--v-text)] cursor-pointer"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </span>
                      ))}
                      <input
                        className="flex-1 min-w-[120px] bg-transparent outline-none text-[12.5px] px-1 py-0.5 placeholder:text-[var(--v-text-3)]"
                        placeholder={tags.length ? '继续添加…' : '输入后回车添加标签'}
                        value={tagDraft}
                        onChange={(e) => setTagDraft(e.target.value)}
                        onBlur={addTag}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            addTag();
                          } else if (e.key === 'Backspace' && !tagDraft && tags.length) {
                            setTags(tags.slice(0, -1));
                          }
                        }}
                      />
                    </div>
                  </div>

                  <div>
                    <FieldLabel>追踪笔记</FieldLabel>
                    <TextArea
                      aria-label="追踪笔记"
                      rows={4}
                      value={notes}
                      onChange={(e) => setNotes(e.target.value)}
                      placeholder="记录来源、业务用途、端口特征或处置意见…"
                      className="w-full"
                    />
                  </div>

                  <div className="flex items-center justify-end gap-3 pt-1">
                    {dirty && <span className="text-[12px] text-amber-500">有未保存的修改</span>}
                    <Button size="sm" isDisabled={saving || !dirty} onPress={handleSave}>
                      <Save className="w-3.5 h-3.5" />
                      {saving ? '保存中…' : '保存'}
                    </Button>
                  </div>
                </div>
              )}
            </Drawer.Body>
          </Drawer.Dialog>
        </Drawer.Content>
      </Drawer.Backdrop>
    </Drawer>
  );
};
