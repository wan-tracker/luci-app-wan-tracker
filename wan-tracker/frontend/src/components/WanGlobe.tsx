import React, { useEffect, useMemo, useRef, useState } from 'react';
import createGlobe from 'cobe';
import { Button, Chip } from '@heroui/react';
import { Compass, Eye, EyeOff, Globe2, Map as MapIcon, Pause, Play, RotateCcw } from 'lucide-react';
import type { CountrySpeed, CountryStat, WanMeta } from '../types';
import { fmtBps, fmtBytes } from '../utils';
import { liveEvents } from '../live';

const COUNTRY_COORDS: Record<string, [number, number]> = {
  CN: [32.06, 118.79],
  HK: [22.32, 114.17],
  TW: [25.03, 121.56],
  MO: [22.2, 113.54],
  US: [37.77, -95.71],
  JP: [35.68, 139.69],
  SG: [1.35, 103.82],
  KR: [37.57, 126.98],
  DE: [51.17, 10.45],
  GB: [51.51, -0.13],
  FR: [48.86, 2.35],
  NL: [52.37, 4.9],
  RU: [55.76, 37.62],
  CA: [45.42, -75.7],
  AU: [-33.87, 151.21],
  IN: [20.59, 78.96],
  BR: [-14.24, -51.93],
  VN: [21.03, 105.85],
  TH: [13.76, 100.5],
  MY: [3.14, 101.69],
  ID: [-6.21, 106.85],
  PH: [14.6, 120.98],
  IT: [41.9, 12.5],
  ES: [40.42, -3.7],
  SE: [59.33, 18.07],
  CH: [46.95, 7.45],
  PL: [52.23, 21.01],
  UA: [50.45, 30.52],
  TR: [39.93, 32.86],
  FI: [60.17, 24.94],
  NO: [59.91, 10.75],
  IE: [53.35, -6.26],
  CZ: [50.08, 14.44],
  AT: [48.21, 16.37],
  BE: [50.85, 4.35],
  DK: [55.68, 12.57],
  RO: [44.43, 26.1],
  BG: [42.7, 23.32],
  MX: [19.43, -99.13],
  AR: [-34.6, -58.38],
  ZA: [-26.2, 28.05],
  AE: [25.2, 55.27],
  IL: [32.08, 34.78],
  IR: [35.69, 51.39],
  PK: [33.68, 73.05],
  BD: [23.81, 90.41],
  NZ: [-36.85, 174.76],
  PT: [38.72, -9.14],
  GR: [37.98, 23.73],
  HU: [47.5, 19.04],
  SK: [48.15, 17.11],
  LT: [54.69, 25.28],
  LV: [56.95, 24.11],
  EE: [59.44, 24.75],
  SC: [-4.68, 55.49],
  LU: [49.61, 6.13],
  KZ: [51.16, 71.47],
  CO: [4.71, -74.07],
  CL: [-33.45, -70.67],
  PE: [-12.05, -77.04],
  EG: [30.04, 31.24],
  NG: [9.08, 7.4],
  KE: [-1.29, 36.82],
  SA: [24.71, 46.68],
  IS: [64.15, -21.94],
  MD: [47.01, 28.86],
  RS: [44.79, 20.45],
  HR: [45.81, 15.98],
  SI: [46.06, 14.51],
  CY: [35.19, 33.38],
  PA: [8.98, -79.52],
  BZ: [17.19, -88.5],
  VG: [18.42, -64.64],
};

const HOME_COORD: [number, number] = [32.06, 118.79];
const GLOBE_SCALE = 1.04;
const SURFACE_R = 0.806;
const FLAT_CENTER_LON = 150; // Pacific-centred world map: Europe left, Americas right, no seam through either

const DEFAULT_RGB_DARK = '148, 163, 184';
const DEFAULT_RGB_LIGHT = '100, 116, 139';
const ACTIVE_ACCENT_RGB = '45, 212, 191';
const ACTIVE_BLOCK_RGB = '244, 63, 94';

type Vec3 = [number, number, number];
type ScreenPt = { x: number; y: number; z: number; occluded: boolean };

function latLonToVec3(lat: number, lon: number): Vec3 {
  const r = (lat * Math.PI) / 180;
  const a = (lon * Math.PI) / 180 - Math.PI;
  const c = Math.cos(r);
  return [-c * Math.cos(a), Math.sin(r), c * Math.sin(a)];
}

function rotatePhi(v: Vec3, phi: number): Vec3 {
  const cp = Math.cos(phi);
  const sp = Math.sin(phi);
  return [cp * v[0] + sp * v[2], v[1], -sp * v[0] + cp * v[2]];
}

function quadBezier(p0: Vec3, p1: Vec3, p2: Vec3, t: number): Vec3 {
  const u = 1 - t;
  return [
    u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0],
    u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1],
    u * u * p0[2] + 2 * u * t * p1[2] + t * t * p2[2],
  ];
}

/** cobe's internal projection scale (its `te()`): depends on flatten + canvas aspect. */
function cobeScale(flatten: number, scale: number, aspect: number) {
  const t = Math.max(1 - flatten, 0.01);
  const a = Math.sin(Math.min(t * Math.PI, Math.PI / 2)) / t;
  const o = Math.sin((t * Math.PI) / 2) / t;
  return (scale * Math.min(aspect / a, 1 / o)) / Math.min(aspect, 1);
}

/** Scale that makes the fully flattened map fill the canvas (2:1 map, small margin). */
function flatFillScale(aspect: number) {
  const base = cobeScale(1, 1, aspect);
  const want = Math.min(0.94 / (0.8 * (Math.PI / 2)), (0.97 * aspect) / (0.8 * Math.PI));
  return want / base;
}

/** Mirror of cobe's marker/arc projection (`ee()` in its source) so overlays line up exactly. */
function projectCobe(vRot: Vec3, anchorAz: number, theta: number, flatten: number, E: number, width: number, height: number): ScreenPt {
  const g = Math.max(1 - flatten, 0.01);
  const K = theta * g;
  const A = Math.cos(K);
  const r = Math.sin(K);
  const d = Math.hypot(vRot[0], vRot[1], vRot[2]) || 1;
  const f = 0.8 / g;
  const rawAz = Math.atan2(vRot[0], vRot[2]);
  const mod = (x: number, m: number) => ((x % m) + m) % m;
  const h = anchorAz + mod(rawAz - anchorAz + Math.PI, Math.PI * 2) - Math.PI;
  const b = g * Math.asin(Math.max(-1, Math.min(1, vRot[1] / d)));
  const e = g * h;
  const rad = f + d - 0.8;
  const cx = Math.cos(b) * Math.sin(e) * rad;
  const cy = Math.sin(b) * rad;
  const cz = Math.cos(b) * Math.cos(e) * rad;
  const by = A * cy - r * (cz + 0.8 - f);
  const bz = r * cy + A * cz;
  const x = (1 + (cx / (width / height)) * E) * 0.5 * width;
  const y = (1 - by * E) * 0.5 * height;
  const visible = (bz >= 0 || Math.hypot(cx, by - r * (f - 0.8)) >= f) && (g >= 0.5 || Math.abs(h) <= Math.PI);
  return { x, y, z: bz, occluded: !visible };
}

function lonToPhi(lon: number): number {
  return -Math.PI / 2 - (lon * Math.PI) / 180;
}

function latToTheta(lat: number): number {
  return Math.max(-0.65, Math.min(0.65, ((lat * Math.PI) / 180) * 0.72));
}

function shortestDelta(from: number, to: number): number {
  const twoPi = Math.PI * 2;
  let d = (((to - from) % twoPi) + twoPi) % twoPi;
  if (d > Math.PI) d -= twoPi;
  return d;
}

function hashPhase(code: string): number {
  let h = 0;
  for (let i = 0; i < code.length; i++) h = (h * 31 + code.charCodeAt(i)) % 997;
  return h / 997;
}

function smoothstep(a: number, b: number, x: number) {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

function arcMid(unit: Vec3, home: Vec3): Vec3 {
  const sum: Vec3 = [unit[0] + home[0], unit[1] + home[1], unit[2] + home[2]];
  const sLen = Math.hypot(sum[0], sum[1], sum[2]);
  const dist = Math.hypot(unit[0] - home[0], unit[1] - home[1], unit[2] - home[2]);
  const elev = 0.96 + Math.min(0.32, dist * 0.22);
  return sLen > 0.01 ? [(sum[0] / sLen) * elev, (sum[1] / sLen) * elev, (sum[2] / sLen) * elev] : [0, elev, 0];
}

interface ArcGeom {
  code: string;
  p0: Vec3;
  mid: Vec3;
  p2: Vec3;
}

interface BurstComet extends ArcGeom {
  rgb: string;
  startedAt: number;
  duration: number;
  inbound: boolean;
}

function ccToFlag(cc: string): string {
  if (!cc || cc.length !== 2) return '🌐';
  const u = cc.toUpperCase();
  return String.fromCodePoint(0x1f1e6 + u.charCodeAt(0) - 65, 0x1f1e6 + u.charCodeAt(1) - 65);
}

function roundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

const STEPS = 32;

interface Props {
  countries: CountryStat[];
  activeCountryCodes: string[];
  activeCountrySpeeds?: Record<string, CountrySpeed>;
  wan?: WanMeta;
  theme: 'dark' | 'light';
  onSelectCountry?: (countryCode: string, countryName: string) => void;
}

export const WanGlobe: React.FC<Props> = ({ countries, activeCountryCodes, activeCountrySpeeds, wan, theme, onSelectCountry }) => {
  const wrapRef = useRef<HTMLDivElement>(null);
  const glCanvasRef = useRef<HTMLCanvasElement>(null);
  const fxCanvasRef = useRef<HTMLCanvasElement>(null);

  const [autoRotate, setAutoRotate] = useState(true);
  const [flatMode, setFlatMode] = useState(false);
  const [showLabels, setShowLabels] = useState(true);
  const [focusedCode, setFocusedCode] = useState<string | null>(null);

  const phiRef = useRef(lonToPhi(HOME_COORD[1]));
  const thetaRef = useRef(0.24);
  const targetPhiRef = useRef<number | null>(null);
  const targetThetaRef = useRef<number | null>(null);
  const flattenRef = useRef(0);
  const flatTargetRef = useRef(0);
  const autoRotateRef = useRef(true);
  const focusedRef = useRef<string | null>(null);
  const dragRef = useRef({ active: false, lastX: 0, lastY: 0, vx: 0, restUntil: 0 });
  const burstsRef = useRef<BurstComet[]>([]);
  const recentPulseUntilRef = useRef<Record<string, { until: number; isBlocked: boolean }>>({});

  const activeSetRef = useRef<Set<string>>(new Set());
  const speedsRef = useRef<Record<string, CountrySpeed>>({});
  const wanRef = useRef<WanMeta | undefined>(wan);
  const showLabelsRef = useRef(true);
  activeSetRef.current = useMemo(() => new Set(activeCountryCodes), [activeCountryCodes]);
  speedsRef.current = activeCountrySpeeds || {};
  wanRef.current = wan;
  showLabelsRef.current = showLabels;
  autoRotateRef.current = autoRotate;
  focusedRef.current = focusedCode;

  const homeUnit = useMemo(() => latLonToVec3(HOME_COORD[0], HOME_COORD[1]), []);
  const homeSurf = useMemo<Vec3>(() => [homeUnit[0] * SURFACE_R, homeUnit[1] * SURFACE_R, homeUnit[2] * SURFACE_R], [homeUnit]);

  const arcDefs = useMemo(() => {
    const valid = countries.filter((c) => c.country_code && COUNTRY_COORDS[c.country_code]);
    const maxCnt = Math.max(1, ...valid.map((c) => c.ip_count));
    return valid.slice(0, 26).map((c) => {
      const coord = COUNTRY_COORDS[c.country_code];
      const unit = latLonToVec3(coord[0], coord[1]);
      return {
        ...c,
        code: c.country_code,
        p0: [unit[0] * SURFACE_R, unit[1] * SURFACE_R, unit[2] * SURFACE_R] as Vec3,
        mid: arcMid(unit, homeUnit),
        p2: homeSurf,
        weight: Math.log10(c.ip_count + 1) / Math.log10(maxCnt + 1),
        phase: hashPhase(c.country_code),
        speed: 0.22 + hashPhase(c.country_code + 's') * 0.14,
      };
    });
  }, [countries, homeUnit, homeSurf]);
  const arcDefsRef = useRef(arcDefs);
  arcDefsRef.current = arcDefs;

  // Flat map: rotate to a fixed Pacific-centred view and stop spinning; globe: resume.
  useEffect(() => {
    flatTargetRef.current = flatMode ? 1 : 0;
    if (flatMode) {
      targetPhiRef.current = lonToPhi(FLAT_CENTER_LON);
      targetThetaRef.current = 0;
      dragRef.current.vx = 0;
    } else {
      targetPhiRef.current = null;
      targetThetaRef.current = null;
      thetaRef.current = 0.24;
    }
  }, [flatMode]);

  // Real WAN events from the SSE stream launch a comet + mark the country active for 6s.
  useEffect(
    () =>
      liveEvents.on((items) => {
        const now = performance.now();
        for (const ev of items) {
          const code = ev.country_code || '';
          if (!code || code === 'CN') continue;
          const coord = COUNTRY_COORDS[code];
          if (!coord) continue;
          const isBlocked = ev.direction === 'inbound_blocked';
          recentPulseUntilRef.current[code] = { until: now + 6000, isBlocked };
          // One comet per country at a time keeps bursts readable during scans.
          if (burstsRef.current.some((b) => b.code === code && now - b.startedAt < 900)) continue;
          const unit = latLonToVec3(coord[0], coord[1]);
          burstsRef.current.push({
            code,
            p0: [unit[0] * SURFACE_R, unit[1] * SURFACE_R, unit[2] * SURFACE_R],
            mid: arcMid(unit, homeUnit),
            p2: homeSurf,
            rgb: isBlocked ? ACTIVE_BLOCK_RGB : ACTIVE_ACCENT_RGB,
            startedAt: now,
            duration: 1400,
            inbound: ev.direction !== 'outbound',
          });
        }
        if (burstsRef.current.length > 32) burstsRef.current = burstsRef.current.slice(-32);
      }),
    [homeUnit, homeSurf]
  );

  useEffect(() => {
    const glCanvas = glCanvasRef.current;
    const fxCanvas = fxCanvasRef.current;
    const wrap = wrapRef.current;
    if (!glCanvas || !fxCanvas || !wrap) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    let sizeW = Math.max(240, wrap.clientWidth);
    let sizeH = Math.max(200, wrap.clientHeight);
    let sizeDirty = false;
    const isDark = theme === 'dark';
    const defaultRgb = isDark ? DEFAULT_RGB_DARK : DEFAULT_RGB_LIGHT;
    const flatScale = () => flatFillScale(sizeW / sizeH);

    const syncFxSize = () => {
      fxCanvas.width = Math.round(sizeW * dpr);
      fxCanvas.height = Math.round(sizeH * dpr);
    };
    syncFxSize();

    // NB: cobe multiplies width/height by devicePixelRatio itself — pass CSS pixels.
    const globe = createGlobe(glCanvas, {
      devicePixelRatio: dpr,
      width: sizeW,
      height: sizeH,
      phi: phiRef.current,
      theta: thetaRef.current,
      dark: isDark ? 1 : 0,
      diffuse: isDark ? 1.3 : 1.15,
      mapSamples: 16000,
      mapBrightness: isDark ? 5.2 : 4.2,
      mapBaseBrightness: isDark ? 0.07 : 0.04,
      baseColor: isDark ? [0.16, 0.18, 0.23] : [0.94, 0.94, 0.96],
      markerColor: [1, 1, 1],
      glowColor: isDark ? [0.08, 0.09, 0.13] : [0.92, 0.93, 0.96],
      scale: GLOBE_SCALE,
      opacity: 0.92,
      markers: [],
      arcs: [],
      flatten: flattenRef.current,
    });

    const ro = new ResizeObserver(() => {
      const nw = Math.max(240, wrap.clientWidth);
      const nh = Math.max(200, wrap.clientHeight);
      if (nw !== sizeW || nh !== sizeH) {
        sizeW = nw;
        sizeH = nh;
        sizeDirty = true;
        syncFxSize();
      }
    });
    ro.observe(wrap);

    const ctx = fxCanvas.getContext('2d');
    let rafId = 0;
    let lastTs = performance.now();

    const drawComet = (c: CanvasRenderingContext2D, pts: ScreenPt[], reverse: boolean, tHead: number, tailLen: number, rgb: string, bright: boolean) => {
      const n = pts.length - 1;
      const at = (i: number) => pts[reverse ? n - i : i];
      const headIdx = Math.min(n, Math.max(0, Math.round(tHead * n)));
      const head = at(headIdx);
      if (!head || head.occluded) return;
      const startIdx = Math.max(0, headIdx - Math.max(4, Math.round(tailLen * n)));
      c.lineCap = 'round';
      for (let i = startIdx; i < headIdx; i++) {
        const a = at(i);
        const b = at(i + 1);
        if (a.occluded || b.occluded) continue;
        const frac = (i - startIdx + 1) / Math.max(1, headIdx - startIdx);
        c.strokeStyle = `rgba(${rgb}, ${(frac * frac * (bright ? 0.95 : 0.8)).toFixed(3)})`;
        c.lineWidth = 0.7 + frac * (bright ? 2.1 : 1.6);
        c.beginPath();
        c.moveTo(a.x, a.y);
        c.lineTo(b.x, b.y);
        c.stroke();
      }
      c.fillStyle = `rgba(${rgb}, 0.22)`;
      c.beginPath();
      c.arc(head.x, head.y, bright ? 6 : 5, 0, Math.PI * 2);
      c.fill();
      c.fillStyle = isDark ? '#ffffff' : `rgb(${rgb})`;
      c.beginPath();
      c.arc(head.x, head.y, bright ? 2.3 : 1.9, 0, Math.PI * 2);
      c.fill();
    };

    const frame = (now: number) => {
      const dt = Math.min(0.05, (now - lastTs) / 1000);
      lastTs = now;

      flattenRef.current += (flatTargetRef.current - flattenRef.current) * Math.min(1, dt * 6);
      if (Math.abs(flatTargetRef.current - flattenRef.current) < 0.0005) flattenRef.current = flatTargetRef.current;

      if (!dragRef.current.active) {
        if (targetPhiRef.current !== null && targetThetaRef.current !== null) {
          const dPhi = shortestDelta(phiRef.current, targetPhiRef.current);
          const dTheta = targetThetaRef.current - thetaRef.current;
          phiRef.current += dPhi * Math.min(1, dt * 6.5);
          thetaRef.current += dTheta * Math.min(1, dt * 6.5);
          if (Math.abs(dPhi) < 0.002 && Math.abs(dTheta) < 0.002) {
            phiRef.current = targetPhiRef.current;
            thetaRef.current = targetThetaRef.current;
            if (flatTargetRef.current < 0.5) {
              targetPhiRef.current = null;
              targetThetaRef.current = null;
            }
          }
        } else if (Math.abs(dragRef.current.vx) > 0.0005) {
          phiRef.current += dragRef.current.vx * dt * 60;
          dragRef.current.vx *= Math.exp(-3.2 * dt);
        } else if (autoRotateRef.current && flatTargetRef.current < 0.5 && now > dragRef.current.restUntil) {
          phiRef.current += dt * 0.15;
        }
      }

      const flat = flattenRef.current;
      const scale = GLOBE_SCALE + (flatScale() - GLOBE_SCALE) * smoothstep(0, 1, flat);
      const E = cobeScale(flat, scale, sizeW / sizeH);
      const phi = phiRef.current;
      const theta = thetaRef.current;

      globe.update(
        sizeDirty
          ? { width: sizeW, height: sizeH, phi, theta, flatten: flat, scale }
          : { phi, theta, flatten: flat, scale }
      );
      sizeDirty = false;

      if (ctx) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, sizeW, sizeH);

        const tSec = now / 1000;
        const curFocus = focusedRef.current;
        const liveSet = activeSetRef.current;
        const recentMap = recentPulseUntilRef.current;
        const blend2d = smoothstep(0.55, 0.98, flat); // globe arcs morph into 2D flight arcs

        const project = (p: Vec3, anchorAz?: number) => {
          const rot = rotatePhi(p, phi);
          return projectCobe(rot, anchorAz ?? Math.atan2(rot[0], rot[2]), theta, flat, E, sizeW, sizeH);
        };
        const homeScreen = project(homeSurf);

        const arcPoints = (g: ArcGeom): ScreenPt[] => {
          const startRot = rotatePhi(g.p0, phi);
          const anchorAz = Math.atan2(startRot[0], startRot[2]);
          const pts: ScreenPt[] = [];
          for (let s = 0; s <= STEPS; s++) pts.push(project(quadBezier(g.p0, g.mid, g.p2, s / STEPS), anchorAz));
          if (blend2d <= 0) return pts;
          // 2D quadratic arc between the two endpoints, each projected with its own anchor (never across the seam)
          const a = project(g.p0);
          const b = homeScreen;
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const lift = Math.min(Math.hypot(dx, dy) * 0.28, sizeH * 0.32);
          const cx = (a.x + b.x) / 2;
          const cy = (a.y + b.y) / 2 - lift * 2;
          for (let s = 0; s <= STEPS; s++) {
            const t = s / STEPS;
            const u = 1 - t;
            const x2 = u * u * a.x + 2 * u * t * cx + t * t * b.x;
            const y2 = u * u * a.y + 2 * u * t * cy + t * t * b.y;
            const p = pts[s];
            pts[s] = {
              x: p.x + (x2 - p.x) * blend2d,
              y: p.y + (y2 - p.y) * blend2d,
              z: 1,
              occluded: blend2d > 0.5 ? false : p.occluded,
            };
          }
          return pts;
        };

        type Projected = {
          item: (typeof arcDefsRef.current)[number];
          pts: ScreenPt[];
          isActive: boolean;
          isFocused: boolean;
          accentRgb: string;
          blockPulse: boolean;
        };
        const projected: Projected[] = [];
        for (const item of arcDefsRef.current) {
          if (item.code === 'CN') continue;
          const recent = recentMap[item.code];
          const hasRecent = Boolean(recent && recent.until > now);
          const blockPulse = hasRecent && recent.isBlocked;
          projected.push({
            item,
            pts: arcPoints(item),
            isActive: liveSet.has(item.code) || hasRecent,
            isFocused: curFocus === item.code,
            accentRgb: blockPulse ? ACTIVE_BLOCK_RGB : ACTIVE_ACCENT_RGB,
            blockPulse,
          });
        }
        projected.sort((a, b) => Number(a.isActive || a.isFocused) - Number(b.isActive || b.isFocused));

        for (const { item, pts, isActive, isFocused, accentRgb, blockPulse } of projected) {
          const highlighted = isActive || isFocused;
          const rgb = highlighted ? accentRgb : defaultRgb;

          ctx.lineWidth = isFocused ? 1.45 : isActive ? 1.2 : 0.85;
          ctx.strokeStyle = `rgba(${rgb}, ${isFocused ? 0.62 : isActive ? 0.4 : isDark ? 0.16 : 0.2})`;
          ctx.beginPath();
          let drawing = false;
          for (const p of pts) {
            if (p.occluded) {
              drawing = false;
              continue;
            }
            if (!drawing) {
              ctx.moveTo(p.x, p.y);
              drawing = true;
            } else ctx.lineTo(p.x, p.y);
          }
          ctx.stroke();

          if (highlighted) {
            const t = (tSec * item.speed + item.phase) % 1;
            // inbound blocks travel country → home, regular traffic home → country
            drawComet(ctx, pts, !blockPulse, t, isFocused ? 0.25 : 0.19, rgb, isFocused);
          }

          const ep = pts[0];
          if (!ep.occluded) {
            const r = highlighted ? 3.4 + item.weight * 1.6 : 2.5 + item.weight * 1.1;
            if (highlighted) {
              ctx.fillStyle = `rgba(${rgb}, 0.16)`;
              ctx.beginPath();
              ctx.arc(ep.x, ep.y, r + 4, 0, Math.PI * 2);
              ctx.fill();
            }
            ctx.fillStyle = isDark ? '#09090b' : '#ffffff';
            ctx.strokeStyle = `rgba(${rgb}, ${highlighted ? 0.95 : isDark ? 0.45 : 0.55})`;
            ctx.lineWidth = highlighted ? 1.7 : 1.2;
            ctx.beginPath();
            ctx.arc(ep.x, ep.y, r, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
          }
        }

        // Real-time event comets
        const alive: BurstComet[] = [];
        for (const b of burstsRef.current) {
          const prog = (now - b.startedAt) / b.duration;
          if (prog >= 1) continue;
          alive.push(b);
          drawComet(ctx, arcPoints(b), !b.inbound, prog, 0.24, b.rgb, true);
        }
        burstsRef.current = alive;

        // Home router node
        if (!homeScreen.occluded) {
          const wave = (tSec * 0.5) % 1;
          ctx.strokeStyle = `rgba(${ACTIVE_ACCENT_RGB}, ${((1 - wave) * 0.4).toFixed(2)})`;
          ctx.lineWidth = 1.1;
          ctx.beginPath();
          ctx.arc(homeScreen.x, homeScreen.y, 6 + wave * 12, 0, Math.PI * 2);
          ctx.stroke();
          ctx.fillStyle = isDark ? '#09090b' : '#ffffff';
          ctx.strokeStyle = isDark ? '#99f6e4' : '#0d9488';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(homeScreen.x, homeScreen.y, 5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = isDark ? '#ffffff' : '#0d9488';
          ctx.beginPath();
          ctx.arc(homeScreen.x, homeScreen.y, 1.8, 0, Math.PI * 2);
          ctx.fill();
        }

        // Flag + live ▲/▼ speed labels: fully opaque, shown only where the node faces the viewer
        if (showLabelsRef.current) {
          type Cand = { code: string; x: number; y: number; tx: number; rx: number; conns: number; priority: number };
          const cands: Cand[] = [];
          const spMap = speedsRef.current;
          const minZ = flat > 0.5 ? -Infinity : 0.18;
          if (!homeScreen.occluded && homeScreen.z > minZ) {
            cands.push({ code: 'CN', x: homeScreen.x, y: homeScreen.y, tx: wanRef.current?.tx_bps || 0, rx: wanRef.current?.rx_bps || 0, conns: 1, priority: 1e12 });
          }
          for (const pItem of projected) {
            const ep = pItem.pts[0];
            if (!ep || ep.occluded || ep.z < minZ) continue;
            if (!pItem.isActive && !pItem.isFocused) continue;
            const cs = spMap[pItem.item.code];
            const rx = cs?.rx_bps || 0;
            const tx = cs?.tx_bps || 0;
            const conns = cs?.conns || 0;
            cands.push({
              code: pItem.item.code,
              x: ep.x,
              y: ep.y,
              tx,
              rx,
              conns,
              priority: (pItem.isFocused ? 1e11 : 0) + (rx + tx) * 10 + conns * 5 + pItem.item.ip_count,
            });
          }
          cands.sort((a, b) => b.priority - a.priority);

          const boxes: { x: number; y: number; w: number; h: number }[] = [];
          const maxLabels = sizeW < 420 ? 4 : sizeW < 900 ? 6 : 8;
          ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
          for (const c of cands) {
            if (boxes.length >= maxLabels) break;
            const hasRate = c.tx > 0 || c.rx > 0;
            const top = hasRate ? `▲ ${fmtBps(c.tx)}` : `${c.code} · ${c.conns || 1} 活跃`;
            const bot = hasRate ? `▼ ${fmtBps(c.rx)}` : '实时连接中';
            const pillW = Math.ceil(36 + Math.max(ctx.measureText(top).width, ctx.measureText(bot).width));
            const pillH = 30;
            let chosen: { x: number; y: number } | null = null;
            for (const [ox, oy] of [
              [10, -pillH - 6],
              [-pillW - 10, -pillH - 6],
              [10, 8],
              [-pillW - 10, 8],
            ] as const) {
              const bx = Math.max(4, Math.min(sizeW - pillW - 4, c.x + ox));
              const by = Math.max(4, Math.min(sizeH - pillH - 4, c.y + oy));
              if (!boxes.some((b) => !(bx + pillW + 4 < b.x || bx > b.x + b.w + 4 || by + pillH + 4 < b.y || by > b.y + b.h + 4))) {
                chosen = { x: bx, y: by };
                break;
              }
            }
            if (!chosen) continue;
            boxes.push({ x: chosen.x, y: chosen.y, w: pillW, h: pillH });

            roundedRect(ctx, chosen.x, chosen.y, pillW, pillH, 8);
            ctx.fillStyle = isDark ? 'rgba(12, 12, 16, 0.9)' : 'rgba(255, 255, 255, 0.94)';
            ctx.fill();
            ctx.strokeStyle = isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(15, 23, 42, 0.12)';
            ctx.lineWidth = 1;
            ctx.stroke();
            ctx.font = '13px -apple-system, BlinkMacSystemFont, "Apple Color Emoji", sans-serif';
            ctx.textBaseline = 'middle';
            ctx.fillText(ccToFlag(c.code), chosen.x + 6, chosen.y + pillH / 2 + 0.5);
            ctx.font = '600 9.5px ui-monospace, SFMono-Regular, Menlo, monospace';
            ctx.textBaseline = 'top';
            ctx.fillStyle = isDark ? '#34d399' : '#059669';
            ctx.fillText(top, chosen.x + 25, chosen.y + 4.5);
            ctx.fillStyle = isDark ? '#60a5fa' : '#2563eb';
            ctx.fillText(bot, chosen.x + 25, chosen.y + 16.5);
            ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
          }
        }
      }

      rafId = requestAnimationFrame(frame);
    };
    rafId = requestAnimationFrame(frame);

    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
      globe.destroy();
    };
  }, [theme, homeSurf]);

  const aimAtCountry = (code: string) => {
    const coord = COUNTRY_COORDS[code];
    if (!coord) return;
    setFocusedCode(code);
    if (flatMode) return; // flat map shows everything already; just highlight
    targetPhiRef.current = lonToPhi(coord[1]);
    targetThetaRef.current = latToTheta(coord[0]);
    dragRef.current.restUntil = performance.now() + 4500;
  };

  const resetHome = () => {
    setFocusedCode(null);
    if (flatMode) return;
    targetPhiRef.current = lonToPhi(HOME_COORD[1]);
    targetThetaRef.current = 0.24;
    dragRef.current.restUntil = performance.now() + 1800;
  };

  const activeSet = activeSetRef.current;
  const focusedCountry = arcDefs.find((c) => c.country_code === focusedCode) || null;
  const activeCount = arcDefs.filter((c) => c.country_code !== 'CN' && activeSet.has(c.country_code)).length;

  return (
    <div className="v-card p-4 sm:p-5 flex flex-col overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <div className="flex items-center gap-2 min-w-0">
          <Globe2 className="w-4 h-4 text-[var(--v-text-2)] shrink-0" />
          <h3 className="text-[13.5px] font-semibold tracking-tight whitespace-nowrap">全球 WAN 流量拓扑</h3>
          <Chip size="sm" variant="soft" color="success" className="font-mono whitespace-nowrap">
            {activeCount} 活跃 / {arcDefs.length} 地区
          </Chip>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <Button
            isIconOnly
            size="sm"
            variant="secondary"
            onPress={() => setShowLabels((v) => !v)}
            aria-label={showLabels ? '隐藏国旗与速率浮标' : '显示国旗与速率浮标'}
          >
            {showLabels ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
          </Button>
          <Button size="sm" variant="secondary" className="whitespace-nowrap" onPress={() => setFlatMode((v) => !v)} aria-label="切换 3D 地球与平面地图">
            {flatMode ? <Globe2 className="w-3.5 h-3.5" /> : <MapIcon className="w-3.5 h-3.5" />}
            <span className="text-[11.5px] whitespace-nowrap">{flatMode ? '3D 地球' : '平面地图'}</span>
          </Button>
          {!flatMode && (
            <Button isIconOnly size="sm" variant="secondary" onPress={() => setAutoRotate((v) => !v)} aria-label={autoRotate ? '暂停旋转' : '继续旋转'}>
              {autoRotate ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            </Button>
          )}
          <Button isIconOnly size="sm" variant="secondary" onPress={resetHome} aria-label="重置视角">
            <RotateCcw className="w-3.5 h-3.5" />
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-[var(--v-text-2)] mb-1 px-0.5">
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <span className="w-2 h-2 rounded-full border-[1.5px] border-slate-400/70" /> 历史线路
        </span>
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <span className="w-2 h-2 rounded-full border-[1.5px] border-teal-400" /> 正在连接
        </span>
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <span className="w-2 h-2 rounded-full border-[1.5px] border-rose-500" /> 实时入站拦截
        </span>
      </div>

      <div
        ref={wrapRef}
        className={`relative w-full h-[300px] sm:h-[400px] lg:h-[480px] select-none touch-pan-y ${
          flatMode ? 'cursor-default' : 'cursor-grab active:cursor-grabbing'
        }`}
        onPointerDown={(e) => {
          if (flatMode || e.pointerType === 'touch') return;
          dragRef.current.active = true;
          dragRef.current.lastX = e.clientX;
          dragRef.current.lastY = e.clientY;
          dragRef.current.vx = 0;
          targetPhiRef.current = null;
          targetThetaRef.current = null;
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onTouchStart={(e) => {
          if (flatMode || e.touches.length !== 1) return;
          const t = e.touches[0];
          dragRef.current.active = true;
          dragRef.current.lastX = t.clientX;
          dragRef.current.lastY = t.clientY;
          dragRef.current.vx = 0;
          targetPhiRef.current = null;
          targetThetaRef.current = null;
        }}
        onTouchMove={(e) => {
          if (!dragRef.current.active || e.touches.length !== 1) return;
          const t = e.touches[0];
          const dx = t.clientX - dragRef.current.lastX;
          dragRef.current.lastX = t.clientX;
          dragRef.current.lastY = t.clientY;
          phiRef.current += dx * 0.0085;
          dragRef.current.vx = dx * 0.0085;
        }}
        onTouchEnd={() => {
          dragRef.current.active = false;
          dragRef.current.restUntil = performance.now() + 2000;
        }}
        onPointerMove={(e) => {
          if (!dragRef.current.active || e.pointerType === 'touch') return;
          const dx = e.clientX - dragRef.current.lastX;
          const dy = e.clientY - dragRef.current.lastY;
          dragRef.current.lastX = e.clientX;
          dragRef.current.lastY = e.clientY;
          phiRef.current += dx * 0.0085;
          thetaRef.current = Math.max(-0.7, Math.min(0.7, thetaRef.current + dy * 0.006));
          dragRef.current.vx = dx * 0.0085;
        }}
        onPointerUp={(e) => {
          if (e.pointerType === 'touch') return;
          dragRef.current.active = false;
          dragRef.current.restUntil = performance.now() + 2000;
        }}
        onPointerCancel={() => {
          dragRef.current.active = false;
        }}
      >
        <canvas ref={glCanvasRef} className="w-full h-full block" />
        <canvas ref={fxCanvasRef} className="pointer-events-none absolute inset-0 w-full h-full block" />

        {focusedCountry && (
          <div className="absolute bottom-2 left-1 right-1 sm:left-auto sm:right-2 sm:w-[255px] p-3 rounded-xl border border-[var(--v-border-strong)] bg-[var(--v-surface-solid)] shadow-xl text-[12px]">
            <div className="flex items-center justify-between gap-2 mb-1.5">
              <span className="font-semibold flex items-center gap-1.5 min-w-0 truncate">
                <Compass className="w-3.5 h-3.5 text-[var(--v-text-2)] shrink-0" />
                {focusedCountry.country_name}
                <span className="font-mono text-[11px] text-[var(--v-text-2)]">({focusedCountry.country_code})</span>
              </span>
              <span className="font-mono font-bold shrink-0">{focusedCountry.ip_count} IP</span>
            </div>
            <div className="flex items-center justify-between text-[11.5px] font-mono text-[var(--v-text-2)] mb-2">
              <span className="text-rose-500">拦截 {focusedCountry.blocked || 0}</span>
              <span className="text-emerald-500">放行 {focusedCountry.allowed || 0}</span>
              <span className="text-sky-500">出站 {focusedCountry.outbound || 0}</span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-mono text-[var(--v-text-2)]">流量 {fmtBytes(focusedCountry.total_bytes)}</span>
              <div className="flex items-center gap-3">
                {onSelectCountry && (
                  <button
                    type="button"
                    onClick={() => onSelectCountry(focusedCountry.country_code, focusedCountry.country_name)}
                    className="text-[11.5px] font-medium underline cursor-pointer text-[var(--v-text)] whitespace-nowrap"
                  >
                    查看该国 IP →
                  </button>
                )}
                <button type="button" onClick={() => setFocusedCode(null)} className="text-[var(--v-text-3)] hover:text-[var(--v-text)] cursor-pointer" aria-label="关闭">
                  ✕
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="mt-2 pt-2.5 border-t border-[var(--v-border)] flex sm:flex-wrap items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0 no-scrollbar">
        {arcDefs.slice(0, 14).map((c) => {
          const isFocused = focusedCode === c.country_code;
          const isActive = activeSet.has(c.country_code);
          return (
            <button
              key={c.country_code}
              type="button"
              onClick={() => (isFocused ? setFocusedCode(null) : aimAtCountry(c.country_code))}
              className={`px-2.5 py-1 rounded-md text-[11.5px] font-medium border transition-colors cursor-pointer inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 ${
                isFocused
                  ? 'bg-[var(--accent)] text-[var(--accent-foreground)] border-transparent'
                  : isActive
                    ? 'bg-teal-500/10 text-teal-500 border-teal-500/30 hover:border-teal-400/60'
                    : 'bg-[var(--v-surface-subtle)] text-[var(--v-text-2)] border-[var(--v-border)] hover:text-[var(--v-text)]'
              }`}
            >
              <span className={`w-1.5 h-1.5 rounded-full ${isActive ? 'bg-teal-400' : 'bg-slate-400/60'}`} />
              <span>{c.country_name}</span>
              <span className="font-mono opacity-75">{c.ip_count}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
};
