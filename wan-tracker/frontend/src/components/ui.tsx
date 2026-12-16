import type { HTMLAttributes } from 'react';

// Minimal KPI / EmptyState building blocks. Their look lives in index.css
// (`.kpi*` / `.empty-state*` in @layer components, so Tailwind classes passed
// via className still win). Replaces the former HeroUI Pro components so the
// UI builds from public npm packages only.

type DivProps = HTMLAttributes<HTMLDivElement>;

const slot = (base: string) => {
  const Slot = ({ className, ...rest }: DivProps) => (
    <div className={className ? `${base} ${className}` : base} {...rest} />
  );
  Slot.displayName = base;
  return Slot;
};

export const KPI = Object.assign(slot('kpi'), {
  Header: slot('kpi__header'),
  Title: slot('kpi__title'),
  Content: slot('kpi__content'),
  Value: slot('kpi__value'),
});

export const EmptyState = Object.assign(slot('empty-state'), {
  Header: slot('empty-state__header'),
  Media: slot('empty-state__media'),
  Title: slot('empty-state__title'),
  Description: slot('empty-state__description'),
  Content: slot('empty-state__content'),
});
