import React from 'react';
import type { Intent, Risk } from '../intent';

const TONE: Record<Risk, string> = {
  info: 'bg-[var(--v-surface-subtle)] text-[var(--v-text-2)]',
  low: 'bg-sky-500/12 text-sky-500',
  mid: 'bg-amber-500/15 text-amber-500',
  high: 'bg-rose-500/15 text-rose-500',
};

export const RISK_LABEL: Record<Risk, string> = { info: '无害', low: '低危', mid: '中危', high: '高危' };

/** Compact "what this inbound wants" pill; full explanation on hover. Renders nothing for outbound. */
export const IntentBadge: React.FC<{ intent: Intent | null }> = ({ intent }) =>
  intent ? (
    <span
      title={`${RISK_LABEL[intent.risk]} · ${intent.detail}`}
      className={`inline-flex items-center gap-1 px-1.5 py-[1px] rounded-md text-[10.5px] font-semibold leading-4 whitespace-nowrap cursor-help ${TONE[intent.risk]}`}
    >
      <span className="w-1 h-1 rounded-full bg-current opacity-80" />
      {intent.label}
      {intent.meta && <span className="font-medium opacity-75">· {intent.meta}</span>}
    </span>
  ) : null;
