import React, { useEffect, useRef } from 'react';
import { ArrowDownLeft, ArrowUpRight } from 'lucide-react';
import type { ThroughputPoint, WanMeta } from '../types';
import { fmtBps, fmtBytes, fmtClock, fmtRateSplit } from '../utils';

interface Props {
  wan: WanMeta;
  history: ThroughputPoint[];
}

const WINDOW_S = 60;
// Render one sample behind real time so the newest segment slides in instead of popping.
const DELAY_S = 1.05;
// The big readouts show a short average refreshed once per second; per-frame values are unreadable.
const READOUT_MS = 1000;
const READOUT_AVG_S = 3;
const RX = '45, 212, 191';
const TX = '129, 140, 248';

type Pt = { x: number; y: number };

// Catmull-Rom → Bézier; control points are clamped to the plot so spikes never dip below zero.
function strokeSmooth(ctx: CanvasRenderingContext2D, pts: Pt[], minY: number, maxY: number) {
  const cy = (y: number) => Math.max(minY, Math.min(maxY, y));
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    ctx.bezierCurveTo(
      p1.x + (p2.x - p0.x) / 6,
      cy(p1.y + (p2.y - p0.y) / 6),
      p2.x - (p3.x - p1.x) / 6,
      cy(p2.y - (p3.y - p1.y) / 6),
      p2.x,
      p2.y
    );
  }
}

export const ThroughputChart: React.FC<Props> = ({ wan, history }) => {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const rxNumRef = useRef<HTMLSpanElement>(null);
  const rxUnitRef = useRef<HTMLElement>(null);
  const txNumRef = useRef<HTMLSpanElement>(null);
  const txUnitRef = useRef<HTMLElement>(null);
  const rxSubRef = useRef<HTMLSpanElement>(null);
  const txSubRef = useRef<HTMLSpanElement>(null);

  const histRef = useRef<ThroughputPoint[]>(history);
  // Server-clock offset (server_ts - perf_seconds), smoothed so tick jitter doesn't shake the scroll.
  const clockRef = useRef<{ offset: number | null; lastTs: number }>({ offset: null, lastTs: 0 });
  const hoverXRef = useRef<number | null>(null);

  useEffect(() => {
    histRef.current = history;
    const last = history[history.length - 1];
    const clk = clockRef.current;
    if (last && last.ts !== clk.lastTs) {
      clk.lastTs = last.ts;
      const measured = last.ts - performance.now() / 1000;
      clk.offset = clk.offset === null || Math.abs(measured - clk.offset) > 2 ? measured : clk.offset + (measured - clk.offset) * 0.15;
    }
  }, [history]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let w = 0;
    let h = 0;
    let dpr = 1;
    const resize = () => {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      w = wrap.clientWidth;
      h = wrap.clientHeight;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);

    let colors = { grid: 'rgba(128,128,128,0.15)', label: 'rgba(128,128,128,0.6)', surface: '#0a0a0c' };
    let colorsAt = 0;
    const readColors = () => {
      const cs = getComputedStyle(wrap);
      colors = {
        grid: cs.getPropertyValue('--v-border').trim() || colors.grid,
        label: cs.getPropertyValue('--v-text-3').trim() || colors.label,
        surface: cs.getPropertyValue('--v-surface-solid').trim() || colors.surface,
      };
    };

    let peak = 10240;
    let readoutAt = -Infinity;
    let lastFrame = performance.now();
    let raf = 0;

    const valueAt = (pts: ThroughputPoint[], t: number, key: 'rx_bps' | 'tx_bps') => {
      for (let i = pts.length - 1; i > 0; i--) {
        if (pts[i - 1].ts <= t) {
          const a = pts[i - 1];
          const b = pts[i];
          const f = b.ts > a.ts ? Math.max(0, Math.min(1, (t - a.ts) / (b.ts - a.ts))) : 1;
          return a[key] + (b[key] - a[key]) * f;
        }
      }
      return pts.length ? pts[0][key] : 0;
    };

    const frame = (now: number) => {
      const dt = Math.min(0.1, (now - lastFrame) / 1000);
      lastFrame = now;
      if (now - colorsAt > 1000) {
        readColors();
        colorsAt = now;
      }

      const pts = histRef.current;
      const lastTs = pts.length ? pts[pts.length - 1].ts : 0;
      const offset = clockRef.current.offset ?? lastTs - now / 1000;
      const tNow = Math.min(lastTs, now / 1000 + offset - DELAY_S);
      const t0 = tNow - WINDOW_S;

      const padT = 14;
      const padB = 6;
      const baseY = h - padB;
      const toX = (ts: number) => ((ts - t0) / WINDOW_S) * w;

      // Visible samples (+ one on each side so the curve enters/leaves smoothly)
      let i0 = 0;
      while (i0 < pts.length - 1 && pts[i0 + 1].ts < t0) i0++;
      let i1 = pts.length - 1;
      while (i1 > 0 && pts[i1 - 1].ts > tNow) i1--;
      const vis = pts.slice(i0, i1 + 1);

      const headRx = valueAt(pts, tNow, 'rx_bps');
      const headTx = valueAt(pts, tNow, 'tx_bps');
      let target = 10240;
      for (const p of vis) target = Math.max(target, p.rx_bps, p.tx_bps);
      target *= 1.18;
      peak += (target - peak) * Math.min(1, dt * 3);
      const toY = (v: number) => baseY - Math.min(1, v / peak) * (baseY - padT);

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      // Grid + scale labels
      ctx.lineWidth = 1;
      ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'bottom';
      for (const r of [0, 1 / 3, 2 / 3, 1]) {
        const y = Math.round(baseY - r * (baseY - padT)) + 0.5;
        ctx.strokeStyle = colors.grid;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
        if (r > 0) {
          ctx.fillStyle = colors.label;
          ctx.fillText(fmtBps(peak * r), w - 2, y - 3);
        }
      }

      if (vis.length >= 2) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, w, h);
        ctx.clip();
        for (const [key, rgb, lw] of [
          ['tx_bps', TX, 1.6],
          ['rx_bps', RX, 1.9],
        ] as const) {
          const line: Pt[] = vis.map((p) => ({ x: toX(p.ts), y: toY(p[key]) }));
          const grad = ctx.createLinearGradient(0, padT, 0, baseY);
          grad.addColorStop(0, `rgba(${rgb}, 0.22)`);
          grad.addColorStop(1, `rgba(${rgb}, 0)`);
          ctx.beginPath();
          strokeSmooth(ctx, line, padT, baseY);
          ctx.lineTo(line[line.length - 1].x, baseY);
          ctx.lineTo(line[0].x, baseY);
          ctx.closePath();
          ctx.fillStyle = grad;
          ctx.fill();
          ctx.beginPath();
          strokeSmooth(ctx, line, padT, baseY);
          ctx.strokeStyle = `rgb(${rgb})`;
          ctx.lineWidth = lw;
          ctx.lineJoin = 'round';
          ctx.lineCap = 'round';
          ctx.stroke();
        }
        ctx.restore();

        // Live head markers on the right edge
        for (const [v, rgb] of [
          [headTx, TX],
          [headRx, RX],
        ] as const) {
          const y = toY(v);
          ctx.fillStyle = `rgba(${rgb}, 0.18)`;
          ctx.beginPath();
          ctx.arc(w - 4, y, 7, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = colors.surface;
          ctx.strokeStyle = `rgb(${rgb})`;
          ctx.lineWidth = 1.8;
          ctx.beginPath();
          ctx.arc(w - 4, y, 3, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }

      // Hover crosshair + tooltip
      const tip = tipRef.current;
      const hx = hoverXRef.current;
      if (hx !== null && vis.length >= 2) {
        const tHover = t0 + (hx / w) * WINDOW_S;
        let best = vis[0];
        for (const p of vis) if (Math.abs(p.ts - tHover) < Math.abs(best.ts - tHover)) best = p;
        const x = toX(best.ts);
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = colors.label;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, padT);
        ctx.lineTo(x, baseY);
        ctx.stroke();
        ctx.setLineDash([]);
        for (const [v, rgb] of [
          [best.rx_bps, RX],
          [best.tx_bps, TX],
        ] as const) {
          ctx.fillStyle = `rgb(${rgb})`;
          ctx.beginPath();
          ctx.arc(x, toY(v), 3.5, 0, Math.PI * 2);
          ctx.fill();
        }
        if (tip) {
          tip.style.display = 'block';
          const left = x > w * 0.62 ? x - tip.offsetWidth - 10 : x + 10;
          tip.style.transform = `translate(${Math.round(left)}px, 0)`;
          tip.innerHTML = `<div style="color:var(--v-text-2)">${fmtClock(best.ts)}</div><div style="color:rgb(${RX})">↓ ${fmtBps(
            best.rx_bps
          )}</div><div style="color:rgb(${TX})">↑ ${fmtBps(best.tx_bps)}</div>`;
        }
      } else if (tip) {
        tip.style.display = 'none';
      }

      // Big readouts: last few seconds averaged, plus 1-minute average/peak for context (no React re-render)
      if (now - readoutAt >= READOUT_MS && pts.length) {
        readoutAt = now;
        for (const [key, numEl, unitEl, subEl] of [
          ['rx_bps', rxNumRef.current, rxUnitRef.current, rxSubRef.current],
          ['tx_bps', txNumRef.current, txUnitRef.current, txSubRef.current],
        ] as const) {
          let curSum = 0;
          let curN = 0;
          let minSum = 0;
          let minN = 0;
          let minPeak = 0;
          for (let i = pts.length - 1; i >= 0 && pts[i].ts > lastTs - WINDOW_S; i--) {
            const v = pts[i][key];
            if (pts[i].ts > lastTs - READOUT_AVG_S) {
              curSum += v;
              curN++;
            }
            minSum += v;
            minN++;
            minPeak = Math.max(minPeak, v);
          }
          const r = fmtRateSplit(curN ? curSum / curN : 0);
          if (numEl) numEl.textContent = r.num;
          if (unitEl) unitEl.textContent = r.unit;
          // Plain numbers only, so innerHTML is safe; on phones the two values stack to keep RX/TX side by side.
          if (subEl)
            subEl.innerHTML = `<span>均 ${fmtBps(minN ? minSum / minN : 0)}</span><span class="hidden sm:inline"> · </span><span>峰 ${fmtBps(
              minPeak
            )}</span>`;
        }
      }

      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, []);

  return (
    <div className="v-card p-5 flex flex-col justify-between h-full">
      <div className="flex flex-wrap items-start justify-between gap-4 mb-3">
        <div>
          <div className="text-[13px] font-semibold tracking-tight mb-3 flex items-center gap-2">
            <span>WAN 实时吞吐</span>
            <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-[var(--v-surface-subtle)] text-[var(--v-text-2)]">
              {wan.iface || 'pppoe-wan'}
            </span>
            <span className="inline-flex items-center gap-1 text-[10.5px] font-mono text-emerald-500">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
              LIVE
            </span>
          </div>
          <div className="flex flex-wrap items-start gap-x-8 gap-y-3" title="大字为近 3 秒均值，小字为近 1 分钟均值 / 峰值">
            <div className="flex flex-col leading-tight">
              <span className="inline-flex items-center gap-1.5 text-[11.5px] text-[var(--v-text-2)] mb-1">
                <ArrowDownLeft className="w-3 h-3 text-teal-400" />
                下行 RX
              </span>
              <span className="text-[28px] font-bold tracking-tight font-mono leading-none">
                <span ref={rxNumRef}>0</span>
                <small ref={rxUnitRef} className="ml-1 text-[13px] font-medium text-[var(--v-text-2)]">
                  B/s
                </small>
              </span>
              <span ref={rxSubRef} className="mt-1.5 flex flex-col sm:flex-row text-[11px] font-mono text-[var(--v-text-3)] whitespace-pre" />
            </div>
            <div className="flex flex-col leading-tight">
              <span className="inline-flex items-center gap-1.5 text-[11.5px] text-[var(--v-text-2)] mb-1">
                <ArrowUpRight className="w-3 h-3 text-indigo-400" />
                上行 TX
              </span>
              <span className="text-[28px] font-bold tracking-tight font-mono leading-none">
                <span ref={txNumRef}>0</span>
                <small ref={txUnitRef} className="ml-1 text-[13px] font-medium text-[var(--v-text-2)]">
                  B/s
                </small>
              </span>
              <span ref={txSubRef} className="mt-1.5 flex flex-col sm:flex-row text-[11px] font-mono text-[var(--v-text-3)] whitespace-pre" />
            </div>
          </div>
        </div>

        <div className="ml-auto text-right text-[12px] text-[var(--v-text-2)] space-y-1">
          <div>
            累计下行 <strong className="font-mono text-[var(--v-text)]">{fmtBytes(wan.rx_bytes)}</strong>
          </div>
          <div>
            累计上行 <strong className="font-mono text-[var(--v-text)]">{fmtBytes(wan.tx_bytes)}</strong>
          </div>
        </div>
      </div>

      <div
        ref={wrapRef}
        className="relative w-full h-[190px] select-none"
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          hoverXRef.current = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
        }}
        onMouseLeave={() => {
          hoverXRef.current = null;
        }}
      >
        <canvas ref={canvasRef} className="absolute inset-0 w-full h-full block" />
        <div
          ref={tipRef}
          className="pointer-events-none absolute top-2 left-0 z-10 px-2.5 py-1.5 rounded-lg text-[11.5px] font-mono shadow-lg border border-[var(--v-border-strong)] bg-[var(--v-surface-solid)]"
          style={{ display: 'none' }}
        />
      </div>

      <div className="flex justify-between text-[11px] font-mono text-[var(--v-text-3)] mt-1.5">
        <span>−60s</span>
        <span className="hidden sm:inline">大字：近 {READOUT_AVG_S} 秒均值 · 小字：近 1 分钟均值 / 峰值</span>
        <span>now</span>
      </div>
    </div>
  );
};
