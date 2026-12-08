import React, { useEffect, useState } from 'react';
import { Button, Input, Separator, Switch } from '@heroui/react';
import { Eye, FileText, PlugZap, Send, Sparkles } from 'lucide-react';
import type { AIConfig, AIFormat, DigestReport } from '../types';
import { apiFetch, errText } from '../utils';
import { DigestReportView } from './DigestReportView';

const FORMATS: { id: AIFormat; label: string; placeholder: string }[] = [
  { id: 'responses', label: 'Responses', placeholder: 'https://api.openai.com/v1' },
  { id: 'chat', label: 'Chat', placeholder: 'https://api.openai.com/v1' },
  { id: 'anthropic', label: 'Anthropic', placeholder: 'https://api.anthropic.com' },
];

const SUFFIX: Record<AIFormat, string> = { responses: '/responses', chat: '/chat/completions', anthropic: '/messages' };

// Mirrors aiEndpoint() in llm.go so the user sees the exact URL that will be called.
function endpointOf(format: AIFormat, raw: string) {
  const base = raw.trim().replace(/\/+$/, '');
  if (!base) return '';
  const suffix = SUFFIX[format];
  if (base.endsWith(suffix)) return base;
  if (format === 'anthropic') return base + (base.endsWith('/v1') ? '' : '/v1') + suffix;
  try {
    if (new URL(base).pathname.replace(/\//g, '') === '') return base + '/v1' + suffix;
  } catch {
    // incomplete URL while typing
  }
  return base + suffix;
}

type Form = Pick<AIConfig, 'ai_format' | 'ai_base_url' | 'ai_model' | 'ai_digest_enabled' | 'ai_digest_hour'>;

const formOf = (c: AIConfig): Form => ({
  ai_format: c.ai_format,
  ai_base_url: c.ai_base_url,
  ai_model: c.ai_model,
  ai_digest_enabled: c.ai_digest_enabled,
  ai_digest_hour: c.ai_digest_hour,
});

interface Props {
  discordReady: boolean;
  onToast: (msg: string) => void;
  onChange: (cfg: AIConfig) => void;
}

export const AiSettingsCard: React.FC<Props> = ({ discordReady, onToast, onChange }) => {
  const [cfg, setCfg] = useState<AIConfig | null>(null);
  const [form, setForm] = useState<Form>({ ai_format: 'chat', ai_base_url: '', ai_model: '', ai_digest_enabled: false, ai_digest_hour: 9 });
  const [keyDraft, setKeyDraft] = useState(''); // only a newly typed key; empty = keep saved one
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [digesting, setDigesting] = useState<'preview' | 'push' | null>(null);
  const [pushingLast, setPushingLast] = useState(false);
  const [digest, setDigest] = useState<DigestReport | null>(null);

  const apply = (c: AIConfig) => {
    setCfg(c);
    setForm(formOf(c));
    onChange(c);
  };

  useEffect(() => {
    apiFetch<AIConfig>('/api/ai')
      .then(apply)
      .catch(() => {});
    apiFetch<{ report: DigestReport | null }>('/api/ai/digest')
      .then((r) => {
        if (r?.report?.text) setDigest(r.report);
      })
      .catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const runDigest = async (send: boolean) => {
    setDigesting(send ? 'push' : 'preview');
    try {
      const r = await apiFetch<DigestReport>('/api/ai/digest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ send }),
      });
      setDigest(r);
      if (send) {
        onToast(r.sent ? '每日摘要已生成并推送到 Discord' : `摘要已生成，但推送失败：${r.send_error || '未知原因'}`);
      } else {
        onToast('每日摘要预览已生成');
      }
    } catch (e) {
      onToast(errText(e, '生成摘要失败'));
    } finally {
      setDigesting(null);
    }
  };

  const pushLastDigest = async () => {
    setPushingLast(true);
    try {
      const r = await apiFetch<DigestReport>('/api/ai/digest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ send_last: true }),
      });
      setDigest(r);
      onToast(r.sent ? '已推送到 Discord' : `推送失败：${r.send_error || '未知原因'}`);
    } catch (e) {
      onToast(errText(e, '推送失败'));
    } finally {
      setPushingLast(false);
    }
  };

  const post = (extra: Record<string, unknown>) =>
    apiFetch<{ config: AIConfig }>('/api/ai', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...form, ...extra }),
    });

  const set = <K extends keyof Form>(k: K, v: Form[K]) => {
    setForm((f) => ({ ...f, [k]: v }));
    setTest(null);
  };

  const endpoint = endpointOf(form.ai_format, form.ai_base_url);
  const dirty = !!cfg && (JSON.stringify(formOf(cfg)) !== JSON.stringify(form) || keyDraft.trim() !== '');
  const fmt = FORMATS.find((f) => f.id === form.ai_format) || FORMATS[1];

  return (
    <div className="v-card p-5 sm:p-6 space-y-5 h-fit">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 rounded-xl bg-[var(--v-surface-subtle)] border border-[var(--v-border)] flex items-center justify-center shrink-0">
          <Sparkles className="w-5 h-5" />
        </div>
        <div>
          <h2 className="text-[15px] font-semibold">AI 分析</h2>
          <p className="text-[12px] text-[var(--v-text-2)]">在 IP 详情里让模型解读一个 IP，或每天推送一份摘要。模型只看汇总数据、只给意见，不会改防火墙</p>
        </div>
      </div>

      <Separator />

      <div className="space-y-4">
        <div>
          <label className="block text-[12px] text-[var(--v-text-2)] mb-1.5">接口格式</label>
          <div className="v-seg w-full sm:w-auto" role="tablist" aria-label="接口格式">
            {FORMATS.map((f) => (
              <button
                key={f.id}
                type="button"
                role="tab"
                aria-selected={form.ai_format === f.id}
                className={`v-seg-btn flex-1 sm:flex-none justify-center ${form.ai_format === f.id ? 'is-active' : ''}`}
                onClick={() => set('ai_format', f.id)}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        <div>
          <label className="block text-[12px] text-[var(--v-text-2)] mb-1.5">接口地址</label>
          <Input
            aria-label="接口地址"
            type="url"
            autoComplete="off"
            spellCheck={false}
            value={form.ai_base_url}
            onChange={(e) => set('ai_base_url', e.target.value)}
            placeholder={fmt.placeholder}
            className="w-full font-mono"
          />
          <div className="mt-1.5 text-[11.5px] text-[var(--v-text-3)] break-all">
            {endpoint ? (
              <>
                实际请求 <span className="font-mono text-[var(--v-text-2)]">POST {endpoint}</span>
              </>
            ) : form.ai_format === 'anthropic' ? (
              '填到域名即可（或带 /v1），也可以直接填完整的 /messages 地址'
            ) : (
              '填到 /v1 为止，也可以直接填完整的接口地址'
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-[12px] text-[var(--v-text-2)] mb-1.5">模型</label>
            <Input
              aria-label="模型"
              autoComplete="off"
              spellCheck={false}
              value={form.ai_model}
              onChange={(e) => set('ai_model', e.target.value)}
              placeholder={form.ai_format === 'anthropic' ? 'claude-sonnet-5-5' : 'gpt-5-mini'}
              className="w-full font-mono"
            />
          </div>
          <div>
            <label className="block text-[12px] text-[var(--v-text-2)] mb-1.5">API Key</label>
            <Input
              aria-label="API Key"
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              value={keyDraft}
              onChange={(e) => {
                setKeyDraft(e.target.value);
                setTest(null);
              }}
              placeholder={cfg?.ai_key_set ? '已保存 · 留空保持不变' : '本地模型可以不填'}
              className="w-full font-mono"
            />
          </div>
        </div>
        {cfg?.ai_key_set ? (
          <div className="-mt-2 flex items-center justify-between gap-3 text-[11.5px] text-[var(--v-text-2)]">
            <span className="truncate">Key 已加密保存 · {cfg.ai_key_hint}</span>
            <button
              type="button"
              className="shrink-0 text-rose-500 hover:underline cursor-pointer"
              onClick={async () => {
                if (!window.confirm('删除已保存的 API Key？')) return;
                try {
                  apply((await post({ ai_api_key_clear: true })).config);
                  onToast('已删除 API Key');
                } catch (e) {
                  onToast(errText(e, '删除失败'));
                }
              }}
            >
              删除
            </button>
          </div>
        ) : (
          cfg?.ai_key_hint && <div className="-mt-2 text-[11.5px] text-amber-500">{cfg.ai_key_hint}</div>
        )}

        {test && (
          <div
            className={`rounded-lg border px-3 py-2.5 text-[12.5px] break-words ${
              test.ok ? 'border-emerald-500/30 bg-emerald-500/[0.06]' : 'border-rose-500/30 bg-rose-500/[0.06] text-rose-500'
            }`}
          >
            {test.text}
          </div>
        )}
      </div>

      <Separator />

      <div className="space-y-3">
        <div className="flex items-center justify-between gap-3 py-1">
          <div>
            <div className="text-[13px] font-medium">每日摘要</div>
            <div className="text-[11.5px] text-[var(--v-text-2)]">
              按规范安全审计版式整理过去 24 小时态势，支持面板预览与 Discord 推送
              {!discordReady && <span className="text-amber-500">（自动推送需先启用上面的 Discord 推送）</span>}
            </div>
          </div>
          <Switch
            aria-label="每日摘要"
            size="sm"
            isSelected={form.ai_digest_enabled}
            onChange={(v) => set('ai_digest_enabled', v)}
          >
            <Switch.Content>
              <Switch.Control>
                <Switch.Thumb />
              </Switch.Control>
            </Switch.Content>
          </Switch>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-[var(--v-text-2)]">
          <div className="flex items-center gap-2">
            每天
            <select
              aria-label="推送时间"
              className="h-8 px-2 rounded-lg border border-[var(--v-border-strong)] bg-transparent text-[var(--v-text)] font-mono outline-none cursor-pointer"
              value={form.ai_digest_hour}
              onChange={(e) => set('ai_digest_hour', Number(e.target.value))}
            >
              {Array.from({ length: 24 }, (_, h) => (
                <option key={h} value={h}>
                  {String(h).padStart(2, '0')}:00
                </option>
              ))}
            </select>
            推送
          </div>
          <div className="flex flex-wrap items-center gap-1.5 ml-auto">
            {discordReady ? (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  isDisabled={digesting !== null || !cfg?.ai_ready || dirty}
                  onPress={() => runDigest(false)}
                >
                  <Eye className="w-3.5 h-3.5" />
                  {digesting === 'preview' ? '生成中…' : '仅预览'}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  isDisabled={digesting !== null || !cfg?.ai_ready || dirty}
                  onPress={() => runDigest(true)}
                >
                  <Send className="w-3.5 h-3.5" />
                  {digesting === 'push' ? '生成中…' : '生成并推送'}
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                variant="secondary"
                isDisabled={digesting !== null || !cfg?.ai_ready || dirty}
                onPress={() => runDigest(false)}
              >
                <FileText className="w-3.5 h-3.5" />
                {digesting !== null ? '生成中…' : '现在生成一份'}
              </Button>
            )}
          </div>
        </div>
        {digest && (
          <DigestReportView
            report={digest}
            discordReady={discordReady}
            pushing={pushingLast}
            onPush={pushLastDigest}
            onToast={onToast}
          />
        )}
      </div>

      <div className="flex flex-wrap justify-end gap-2 pt-1">
        <Button
          size="sm"
          variant="secondary"
          isDisabled={testing || !form.ai_base_url.trim() || !form.ai_model.trim()}
          onPress={async () => {
            setTesting(true);
            setTest(null);
            try {
              const r = await apiFetch<{ reply: string; ms: number }>('/api/ai/test', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...form, ai_api_key: keyDraft.trim() }),
              });
              setTest({ ok: true, text: `连接成功 · ${(r.ms / 1000).toFixed(1)} 秒 · 模型回复：${r.reply}` });
            } catch (e) {
              setTest({ ok: false, text: `连接失败：${errText(e, '未知错误')}` });
            } finally {
              setTesting(false);
            }
          }}
        >
          <PlugZap className="w-3.5 h-3.5" />
          {testing ? '测试中…' : '测试连接'}
        </Button>
        <Button
          size="sm"
          isDisabled={saving || !dirty}
          onPress={async () => {
            setSaving(true);
            try {
              apply((await post({ ai_api_key: keyDraft.trim() })).config);
              setKeyDraft('');
              onToast('已保存 AI 设置');
            } catch (e) {
              onToast(errText(e, '保存失败'));
            } finally {
              setSaving(false);
            }
          }}
        >
          保存
        </Button>
      </div>
    </div>
  );
};
