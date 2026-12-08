import React, { useCallback, useEffect, useState } from 'react';
import { Button } from '@heroui/react';
import { Ban, Radar, RotateCw } from 'lucide-react';
import type { ScanCampaign } from '../types';
import { apiFetch, errText, fmtShortTime } from '../utils';

interface Props {
  onToast: (msg: string) => void;
  onBanned: () => void;
  onOpenIp: (ip: string) => void;
}

const CampaignRow: React.FC<{ c: ScanCampaign } & Props> = ({ c, onToast, onBanned, onOpenIp }) => {
  const [expanded, setExpanded] = useState(false);
  const [hours, setHours] = useState(168);
  const [busy, setBusy] = useState(false);
  const pending = c.ips.filter((x) => !x.banned);

  const banAll = async () => {
    if (!window.confirm(`拉黑 ${c.asn_org || c.key} 的 ${pending.length} 个 IP？拉黑后路由器和内网也无法访问这些地址。`)) return;
    setBusy(true);
    try {
      const r = await apiFetch<{ banned: number; failed?: string[] }>('/api/bans/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ips: pending.map((x) => x.ip), reason: `分布式扫描 ${c.key} ${c.asn_org}`.trim(), duration_hours: hours }),
      });
      onToast(`已拉黑 ${r.banned} 个 IP${r.failed?.length ? `，${r.failed.length} 个失败` : ''}`);
      onBanned();
    } catch (e) {
      onToast(errText(e, '拉黑失败'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative rounded-xl border border-[var(--v-border)] overflow-hidden">
      <span className={`absolute left-0 inset-y-0 w-[3px] ${c.active ? 'bg-amber-500' : 'bg-[var(--v-border-strong)]'}`} />
      <div className="pl-5 pr-4 py-4 space-y-3">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <span className="font-mono text-[13px] font-semibold">{c.key}</span>
          <span className="text-[13px] font-medium truncate max-w-full">{c.asn_org || '未知网络'}</span>
          {c.country && <span className="text-[12px] text-[var(--v-text-2)]">{c.country}</span>}
          {c.active ? (
            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-amber-500/12 text-amber-500">
              <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
              进行中
            </span>
          ) : (
            <span className="px-2 py-0.5 rounded-md text-[11px] text-[var(--v-text-3)] bg-[var(--v-surface-subtle)]">已停止</span>
          )}
        </div>

        <div className="flex flex-wrap gap-x-5 gap-y-1 text-[12px] text-[var(--v-text-2)]">
          <span>
            <strong className="font-mono text-[var(--v-text)]">{c.ips.length}</strong> 个 IP
          </span>
          <span>
            试探 <strong className="font-mono text-[var(--v-text)]">{c.ports.toLocaleString()}</strong> 个端口
            <span className="text-[var(--v-text-3)]">（{((c.ports / 65535) * 100).toFixed(0)}%）</span>
          </span>
          <span>
            <strong className="font-mono text-[var(--v-text)]">{c.hits.toLocaleString()}</strong> 次
          </span>
          <span className="font-mono text-[var(--v-text-3)]">
            {fmtShortTime(c.first).slice(0, 11)} – {fmtShortTime(c.last).slice(0, 11)}
          </span>
        </div>

        {expanded && (
          <div className="flex flex-wrap gap-1.5">
            {c.ips.map((x) => (
              <button
                key={x.ip}
                type="button"
                title={`${x.ports} 个端口 · ${x.hits} 次${x.banned ? ' · 已拉黑' : ''}`}
                onClick={() => onOpenIp(x.ip)}
                className={`px-2 py-0.5 rounded-md border text-[11.5px] font-mono cursor-pointer hover:border-[var(--v-border-strong)] ${
                  x.banned
                    ? 'border-rose-500/30 text-rose-500/80 line-through decoration-rose-500/50'
                    : 'border-[var(--v-border)] text-[var(--v-text-2)]'
                }`}
              >
                {x.ip}
              </button>
            ))}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="text-[12px] text-[var(--v-text-2)] hover:text-[var(--v-text)] cursor-pointer"
          >
            {expanded
              ? '收起 IP 列表'
              : `查看 ${c.ips.length} 个 IP${c.ips.length - pending.length ? `（已拉黑 ${c.ips.length - pending.length}）` : ''}`}
          </button>
          {pending.length === 0 ? (
            <span className="text-[12px] text-[var(--v-text-3)]">已全部拉黑</span>
          ) : (
            <div className="h-8 flex items-stretch rounded-lg overflow-hidden border border-rose-500/50">
              <select
                aria-label="封禁时长"
                title="云主机 IP 会被转给别人使用，拉黑也会挡住你访问这些地址，所以默认 7 天"
                className="bg-transparent pl-2.5 pr-1 text-[12px] text-[var(--v-text-2)] outline-none cursor-pointer"
                value={hours}
                onChange={(e) => setHours(Number(e.target.value))}
              >
                <option value={24}>24 小时</option>
                <option value={168}>7 天</option>
                <option value={720}>30 天</option>
                <option value={0}>永久</option>
              </select>
              <button
                type="button"
                disabled={busy}
                onClick={banAll}
                className="px-3 inline-flex items-center gap-1.5 bg-rose-500 hover:bg-rose-600 text-white text-[12.5px] font-semibold cursor-pointer disabled:opacity-50"
              >
                <Ban className="w-3.5 h-3.5" />
                {busy ? '拉黑中…' : pending.length === c.ips.length ? `拉黑全部 ${pending.length} 个` : `拉黑其余 ${pending.length} 个`}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export const ScanCampaigns: React.FC<Props> = (props) => {
  const [items, setItems] = useState<ScanCampaign[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async (refresh = false) => {
    try {
      const r = await apiFetch<{ items: ScanCampaign[] }>(`/api/scan-campaigns${refresh ? '?refresh=1' : ''}`);
      setItems(r.items || []);
    } catch {
      setItems((v) => v ?? []);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <div className="v-card p-5 space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-[var(--v-surface-subtle)] border border-[var(--v-border)] flex items-center justify-center shrink-0">
            <Radar className="w-4 h-4" />
          </div>
          <div>
            <h3 className="text-[14px] font-semibold">分布式扫描</h3>
            <p className="text-[11.5px] text-[var(--v-text-2)]">
              同一网络的多个 IP 分头慢速扫你，每个都低于单 IP 扫描门槛。这里列出 24 小时内合计试探超过 1000 个端口的网络
            </p>
          </div>
        </div>
        <Button
          size="sm"
          variant="secondary"
          isIconOnly
          aria-label="重新检测"
          isDisabled={refreshing}
          onPress={async () => {
            setRefreshing(true);
            await load(true);
            setRefreshing(false);
          }}
        >
          <RotateCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
        </Button>
      </div>

      {items === null ? (
        <div className="py-6 text-center text-[12.5px] text-[var(--v-text-3)]">加载中…</div>
      ) : items.length === 0 ? (
        <div className="py-6 text-center text-[12.5px] text-[var(--v-text-3)]">最近 24 小时没有发现大范围的分布式扫描</div>
      ) : (
        <div className="space-y-3">
          {items.map((c) => (
            <CampaignRow
              key={c.key}
              c={c}
              {...props}
              onBanned={() => {
                props.onBanned();
                load();
              }}
            />
          ))}
        </div>
      )}
    </div>
  );
};
