import React, { useMemo, useState } from 'react';
import { Button, Chip } from '@heroui/react';
import { Activity, Check, Copy, ListChecks, Radar, Send, Shield, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { DigestLevel, DigestReport } from '../types';
import { fmtShortTime } from '../utils';

interface Props {
  report: DigestReport;
  discordReady: boolean;
  pushing: boolean;
  onPush: () => void;
  onToast: (msg: string) => void;
}

interface ParsedSection {
  title: string;
  items: { kind: 'bullet' | 'numbered' | 'plain'; index?: string; label?: string; text: string }[];
}

interface ParsedDigest {
  summary: string;
  sections: ParsedSection[];
}

const LEVEL_META: Record<
  DigestLevel,
  {
    label: string;
    chipColor: 'success' | 'warning' | 'danger';
    accentBorder: string;
    accentBg: string;
    dotClass: string;
    Icon: React.ComponentType<{ className?: string }>;
  }
> = {
  normal: {
    label: '正常',
    chipColor: 'success',
    accentBorder: 'border-l-emerald-500',
    accentBg: 'bg-emerald-500/[0.06]',
    dotClass: 'bg-emerald-500',
    Icon: ShieldCheck,
  },
  attention: {
    label: '关注',
    chipColor: 'warning',
    accentBorder: 'border-l-amber-500',
    accentBg: 'bg-amber-500/[0.07]',
    dotClass: 'bg-amber-500',
    Icon: Shield,
  },
  action: {
    label: '需处理',
    chipColor: 'danger',
    accentBorder: 'border-l-rose-500',
    accentBg: 'bg-rose-500/[0.07]',
    dotClass: 'bg-rose-500',
    Icon: ShieldAlert,
  },
};

function parseDigest(raw: string): ParsedDigest {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  let summary = '';
  const sections: ParsedSection[] = [];
  let current: ParsedSection | null = null;
  const loose: string[] = [];

  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (/^(安全等级|风险等级)[：:]/.test(t)) continue;
    if (/^核心结论[：:]/.test(t)) {
      summary = t.replace(/^核心结论[：:]\s*/, '').trim();
      continue;
    }
    const secMatch = t.match(/^(?:\*\*)?【(.+?)】(?:\*\*)?$/);
    if (secMatch) {
      current = { title: secMatch[1].trim(), items: [] };
      sections.push(current);
      continue;
    }
    if (!current) {
      if (!summary) {
        summary = t;
      } else {
        loose.push(t);
      }
      continue;
    }

    const numMatch = t.match(/^(\d+)[.、)]\s*(.+)$/);
    if (numMatch) {
      current.items.push({ kind: 'numbered', index: numMatch[1], text: numMatch[2].trim() });
      continue;
    }
    const bulMatch = t.match(/^[-•·*]\s*(.+)$/);
    if (bulMatch) {
      const body = bulMatch[1].trim();
      const labelMatch = body.match(/^(非白名单|白名单|说明|边界说明|出站威胁|出站威胁情报|追踪与封禁|重点追踪与封禁|分布式扫描|高频端口)[：:]\s*(.+)$/);
      if (labelMatch) {
        current.items.push({ kind: 'bullet', label: labelMatch[1], text: labelMatch[2].trim() });
      } else {
        current.items.push({ kind: 'bullet', text: body });
      }
      continue;
    }
    current.items.push({ kind: 'plain', text: t });
  }

  if (loose.length > 0 && sections.length === 0) {
    sections.push({
      title: '摘要详情',
      items: loose.map((text) => ({ kind: 'plain' as const, text })),
    });
  }
  return { summary, sections };
}

// Highlight IPs, ports, and key security statuses cleanly inside a line.
const TOKEN_RE =
  /((?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?|(?:[0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{0,4}(?:\/\d{1,3})?|\b(?:TCP|UDP|ICMPv?6?)\s+\d{1,5}\b|\bAS\d+\b|已拉黑|未拉黑|命中威胁情报|威胁情报|命中\s+[a-zA-Z0-9_.-]+)/g;

function renderRichText(text: string): React.ReactNode {
  const parts = text.split(TOKEN_RE);
  return parts.map((part, i) => {
    if (!part) return null;
    if (part === '已拉黑') {
      return (
        <span
          key={i}
          className="inline-flex items-center px-1.5 py-[1px] mx-0.5 rounded text-[11px] font-medium bg-emerald-500/12 text-emerald-500 border border-emerald-500/25"
        >
          已拉黑
        </span>
      );
    }
    if (part === '未拉黑') {
      return (
        <span
          key={i}
          className="inline-flex items-center px-1.5 py-[1px] mx-0.5 rounded text-[11px] font-medium bg-amber-500/12 text-amber-500 border border-amber-500/25"
        >
          未拉黑
        </span>
      );
    }
    if (part === '命中威胁情报' || part === '威胁情报' || part.startsWith('命中 ')) {
      return (
        <span key={i} className="font-medium text-rose-500">
          {part}
        </span>
      );
    }
    if (
      /^(?:\d{1,3}\.){3}\d{1,3}/.test(part) ||
      /^(?:[0-9a-fA-F]{1,4}:){2,7}/.test(part) ||
      /^(?:TCP|UDP|ICMPv?6?)\s+\d{1,5}$/.test(part) ||
      /^AS\d+$/.test(part)
    ) {
      return (
        <code
          key={i}
          className="font-mono text-[11.5px] px-1 py-0.5 rounded bg-[var(--v-surface-solid)] border border-[var(--v-border)] text-[var(--v-text)] break-all"
        >
          {part}
        </code>
      );
    }
    return <React.Fragment key={i}>{part}</React.Fragment>;
  });
}

function sectionIcon(title: string) {
  if (title.includes('放行')) return Shield;
  if (title.includes('扫描') || title.includes('探测')) return Radar;
  if (title.includes('出站') || title.includes('追踪')) return Activity;
  if (title.includes('建议')) return ListChecks;
  return Shield;
}

export const DigestReportView: React.FC<Props> = ({ report, discordReady, pushing, onPush, onToast }) => {
  const [copied, setCopied] = useState(false);
  const meta = LEVEL_META[report.level] || LEVEL_META.attention;
  const LevelIcon = meta.Icon;
  const parsed = useMemo(() => parseDigest(report.text), [report.text]);
  const st = report.stats;

  const kpis = [
    {
      label: '非白名单放行',
      value: st.allowed_untrusted > 0 ? `${st.allowed_untrusted} IP · ${st.allowed_untrusted_n.toLocaleString()} 次` : '0',
      tone: st.allowed_untrusted > 0 ? 'text-amber-500' : 'text-emerald-500',
    },
    {
      label: '有效扫描拦截',
      value: `${st.blocked_hits.toLocaleString()} 次 · ${st.blocked_ips} IP`,
      tone: 'text-[var(--v-text)]',
    },
    {
      label: '分布式扫描',
      value:
        st.campaign_count > 0
          ? (st.campaign_unbanned ?? 0) > 0
            ? `${st.campaign_count} 组（${st.campaign_unbanned} 组待封 · ${st.campaign_unbanned_ips ?? 0} IP）`
            : `${st.campaign_count} 组（已全封禁）`
          : '0 组',
      tone: (st.campaign_unbanned ?? 0) > 0 ? 'text-amber-500' : st.campaign_count > 0 ? 'text-emerald-500' : 'text-[var(--v-text)]',
    },
    {
      label: '出站威胁命中',
      value: st.outbound_threat_ips > 0 ? `${st.outbound_threat_ips} IP` : '0',
      tone: st.outbound_threat_ips > 0 ? 'text-rose-500' : 'text-emerald-500',
    },
    {
      label: '白名单放行',
      value: st.allowed_trusted > 0 ? `${st.allowed_trusted} IP · ${st.allowed_trusted_n.toLocaleString()} 次` : '0',
      tone: 'text-[var(--v-text-2)]',
    },
    {
      label: '防火墙黑名单',
      value: `生效 ${st.active_bans} · 新增 ${st.new_bans}`,
      tone: 'text-[var(--v-text)]',
    },
  ];

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(report.text);
      setCopied(true);
      onToast('已复制每日摘要');
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      onToast('复制失败，请手动选中复制');
    }
  };

  return (
    <div className="rounded-xl border border-[var(--v-border)] bg-[var(--v-surface-subtle)] overflow-hidden">
      {/* Header strip */}
      <div className="px-3.5 py-2.5 border-b border-[var(--v-border)] flex flex-wrap items-center justify-between gap-2 bg-[var(--v-surface-solid)]/60">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Chip size="sm" variant="soft" color={meta.chipColor} className="font-medium">
            <span className="inline-flex items-center gap-1">
              <LevelIcon className="w-3 h-3" />
              安全等级 · {meta.label}
            </span>
          </Chip>
          {st?.window_start && st?.window_end && (
            <span className="font-mono text-[11px] text-[var(--v-text-3)] whitespace-nowrap">
              {st.window_start} ~ {st.window_end}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="ghost" className="h-7 px-2 text-[11.5px]" onPress={handleCopy}>
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
            {copied ? '已复制' : '复制'}
          </Button>
          {discordReady && (
            <Button
              size="sm"
              variant="secondary"
              className="h-7 px-2.5 text-[11.5px]"
              isDisabled={pushing}
              onPress={onPush}
            >
              <Send className="w-3 h-3" />
              {pushing ? '推送中…' : report.sent ? '重新推送' : '推送到 Discord'}
            </Button>
          )}
        </div>
      </div>

      <div className="p-3.5 space-y-3.5">
        {/* Core conclusion */}
        {parsed.summary && (
          <div className={`rounded-lg border border-[var(--v-border)] border-l-[3px] ${meta.accentBorder} ${meta.accentBg} px-3 py-2.5`}>
            <div className="text-[10.5px] font-medium uppercase tracking-wider text-[var(--v-text-3)] mb-0.5">核心结论</div>
            <div className="text-[13px] font-medium leading-relaxed text-[var(--v-text)]">{renderRichText(parsed.summary)}</div>
          </div>
        )}

        {/* Deterministic 24h KPI strip */}
        {st && st.generated_at > 0 && (
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            {kpis.map((k) => (
              <div
                key={k.label}
                className="rounded-lg border border-[var(--v-border)] bg-[var(--v-surface-solid)]/70 px-2.5 py-2 min-w-0"
              >
                <div className="text-[10.5px] text-[var(--v-text-3)] truncate">{k.label}</div>
                <div className={`font-mono text-[12px] font-semibold mt-0.5 truncate ${k.tone}`}>{k.value}</div>
              </div>
            ))}
          </div>
        )}

        {/* Structured sections */}
        {parsed.sections.length > 0 && (
          <div className="space-y-3">
            {parsed.sections.map((sec, idx) => {
              const Icon = sectionIcon(sec.title);
              const isAction = sec.title.includes('建议');
              return (
                <div
                  key={`${sec.title}-${idx}`}
                  className={
                    isAction
                      ? 'rounded-lg border border-[var(--v-border-strong)] bg-[var(--v-surface-solid)]/80 px-3 py-2.5 space-y-2'
                      : 'space-y-1.5'
                  }
                >
                  <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--v-text-2)]">
                    <Icon className="w-3.5 h-3.5 text-[var(--v-text-3)] shrink-0" />
                    <span>{sec.title}</span>
                  </div>
                  <div className="space-y-1.5 pl-0.5">
                    {sec.items.map((item, j) => {
                      if (item.kind === 'numbered') {
                        return (
                          <div key={j} className="flex items-start gap-2 text-[12.5px] leading-relaxed">
                            <span className="mt-0.5 w-4 h-4 rounded-full bg-[var(--v-surface-subtle)] border border-[var(--v-border-strong)] text-[10.5px] font-mono font-semibold text-[var(--v-text-2)] flex items-center justify-center shrink-0">
                              {item.index}
                            </span>
                            <span className="min-w-0 break-words text-[var(--v-text)]">{renderRichText(item.text)}</span>
                          </div>
                        );
                      }
                      if (item.kind === 'bullet') {
                        const isNote = item.label === '说明' || item.label === '边界说明';
                        return (
                          <div
                            key={j}
                            className={`flex items-start gap-2 text-[12.5px] leading-relaxed ${
                              isNote ? 'text-[11.5px] text-[var(--v-text-3)]' : 'text-[var(--v-text)]'
                            }`}
                          >
                            <span
                              className={`mt-2 w-1.5 h-1.5 rounded-full shrink-0 ${
                                isNote ? 'bg-[var(--v-text-3)]/50' : 'bg-[var(--v-text-2)]/70'
                              }`}
                            />
                            <div className="min-w-0 break-words">
                              {item.label && (
                                <span className="font-medium text-[var(--v-text-2)] mr-1">{item.label}：</span>
                              )}
                              {renderRichText(item.text)}
                            </div>
                          </div>
                        );
                      }
                      return (
                        <p key={j} className="text-[12.5px] leading-relaxed text-[var(--v-text)] break-words">
                          {renderRichText(item.text)}
                        </p>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Footer metadata */}
        <div className="pt-2 border-t border-[var(--v-border)] flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--v-text-3)]">
          <span className="font-mono">
            {report.generated_at ? `生成于 ${fmtShortTime(report.generated_at)}` : ''}
          </span>
          <span
            className={
              report.sent
                ? 'text-emerald-500'
                : report.send_error
                  ? 'text-rose-500'
                  : 'text-[var(--v-text-3)]'
            }
          >
            {report.sent
              ? '已推送到 Discord'
              : report.send_error
                ? `Discord 推送失败：${report.send_error}`
                : '仅本地预览（未推送到 Discord）'}
          </span>
        </div>
      </div>
    </div>
  );
};
