/**
 * iPhone Duo 主屏幕 App (PWA) 透明侧栏与安全区适配引擎
 * 参考 CFSM-Theme-AnotherLuminaPlus 的真机实测逻辑：
 * - 支持 iPhone Duo 外屏 (466x678 / 382x678) 与内屏 (951x669 / 867x669)
 * - 区分页面铺在 84px 透明侧栏下 vs iOS 27.2+ 放在侧栏旁
 * - 自动识别外屏顺时针横放摄像头在侧栏底部 (cam-bottom) 并上移按钮避让
 * - 桌面调试支持 ?column / ?column=left / ?cam=bottom
 */

export type SideColumnSide = 'left' | 'right';

export interface SafeAreaInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

const PORTRAIT_MIN_INSET = 40;
const LANDSCAPE_MIN_INSET = 70;
const OUTER_DISPLAY_MAX_WIDTH = 720;
const DUO_MIN_ASPECT = 1.38;
const DUO_MAX_ASPECT = 1.5;
const DUO_MAX_SHORT_SIDE = 740;

export const COLUMN_TOP_RESERVE = 174;
export const COLUMN_ITEM_HEIGHT = 48;
export const COLUMN_BAR_PADDING = 8;

export function isDuoDevice(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  if (!/iPhone/.test(navigator.userAgent) || navigator.maxTouchPoints <= 0) return false;
  const short = Math.min(window.screen?.width ?? 0, window.screen?.height ?? 0);
  const long = Math.max(window.screen?.width ?? 0, window.screen?.height ?? 0);
  return short > 0 && short <= DUO_MAX_SHORT_SIDE && long / short < 1.6;
}

export function isDuoFullScreen(input: {
  touchIOS: boolean;
  isIPhoneUA: boolean;
  screenWidth: number;
  screenHeight: number;
  width: number;
  height: number;
}): boolean {
  if (!input.touchIOS) return false;
  const screenShort = Math.min(input.screenWidth, input.screenHeight);
  if (!input.isIPhoneUA && screenShort > DUO_MAX_SHORT_SIDE) return false;
  const short = Math.min(input.width, input.height);
  const long = Math.max(input.width, input.height);
  if (short <= 0 || short > DUO_MAX_SHORT_SIDE) return false;
  const aspect = long / short;
  return aspect >= DUO_MIN_ASPECT && aspect <= DUO_MAX_ASPECT;
}

export function pickSideColumn(input: {
  eligible: boolean;
  insets: SafeAreaInsets;
  portrait: boolean;
  duoFullScreen?: boolean;
  rotatedClockwise?: boolean;
}): SideColumnSide | null {
  const { left, right } = input.insets;
  if (input.eligible) {
    const minInset = input.portrait ? PORTRAIT_MIN_INSET : LANDSCAPE_MIN_INSET;
    if (right >= minInset && right >= left) return 'right';
    if (left >= minInset) return 'left';
  }
  if (!input.duoFullScreen) return null;
  if (right > left) return 'right';
  if (left > right) return 'left';
  if (input.portrait) return 'right';
  return input.rotatedClockwise ? 'right' : 'left';
}

export function isCameraAtColumnBottom(input: {
  side: SideColumnSide | null;
  width: number;
  height: number;
  rotatedClockwise: boolean;
}): boolean {
  return (
    input.side !== null &&
    input.width > input.height &&
    input.width <= OUTER_DISPLAY_MAX_WIDTH &&
    input.rotatedClockwise
  );
}

function readSimulation(): { side: SideColumnSide | null; camBottom: boolean } {
  try {
    const params = new URLSearchParams(window.location.search);
    const side = params.has('column') ? (params.get('column') === 'left' ? 'left' : 'right') : null;
    return { side, camBottom: params.get('cam') === 'bottom' };
  } catch {
    return { side: null, camBottom: false };
  }
}

function rotatedClockwise(): boolean {
  const legacy = (window as Window & { orientation?: unknown }).orientation;
  if (typeof legacy === 'number') return legacy === -90;
  const angle = window.screen?.orientation?.angle;
  return typeof angle === 'number' && angle === 270;
}

let currentSide: SideColumnSide | null = null;
const listeners = new Set<() => void>();
let installed = false;
let collectDebug: (() => Record<string, unknown>) | null = null;

export function getSideColumnSide(): SideColumnSide | null {
  return currentSide;
}

export function getSideColumnDebug(): Record<string, unknown> | null {
  return collectDebug?.() ?? null;
}

export function subscribeSideColumn(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function installSideColumnDetection(): void {
  if (installed || typeof window === 'undefined' || typeof document === 'undefined') return;
  installed = true;

  const root = document.documentElement;
  const sim = readSimulation();
  if (sim.side) root.classList.add(sim.side === 'left' ? 'sim-col-left' : 'sim-col-right');

  const isIPhone = /iPhone/.test(navigator.userAgent) && navigator.maxTouchPoints > 0;
  const touchIOS = /iPhone|iPad|Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 0;
  const isStandalone =
    (navigator as Navigator & { standalone?: boolean }).standalone === true ||
    (typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches);

  const probe = document.createElement('div');
  probe.style.cssText =
    'position:fixed;inset:0;pointer-events:none;visibility:hidden;z-index:-1;' +
    'padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px);';

  const ensureProbe = () => {
    if (!probe.isConnected && document.body) {
      document.body.appendChild(probe);
    }
  };

  const readInsets = (): SafeAreaInsets => {
    ensureProbe();
    if (!probe.isConnected) return { top: 0, right: 0, bottom: 0, left: 0 };
    const cs = getComputedStyle(probe);
    return {
      top: parseFloat(cs.paddingTop) || 0,
      right: parseFloat(cs.paddingRight) || 0,
      bottom: parseFloat(cs.paddingBottom) || 0,
      left: parseFloat(cs.paddingLeft) || 0,
    };
  };

  const evaluate = () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const sw = window.screen?.width ?? 0;
    const sh = window.screen?.height ?? 0;
    const portrait = h >= w;
    const insets = readInsets();
    const cw = rotatedClockwise();
    const duoFull = isDuoFullScreen({
      touchIOS,
      isIPhoneUA: isIPhone,
      screenWidth: sw,
      screenHeight: sh,
      width: w,
      height: h,
    });

    const side: SideColumnSide | null =
      sim.side ??
      pickSideColumn({
        eligible: isIPhone && isStandalone,
        insets,
        portrait,
        duoFullScreen: duoFull && isStandalone,
        rotatedClockwise: cw,
      });

    const camBottom =
      sim.camBottom ||
      isCameraAtColumnBottom({
        side,
        width: w,
        height: h,
        rotatedClockwise: cw,
      });

    root.classList.toggle('has-side-column', side !== null);
    root.classList.toggle('side-left', side === 'left');
    root.classList.toggle('side-right', side === 'right');
    root.classList.toggle('cam-bottom', camBottom);

    if (currentSide !== side) {
      currentSide = side;
      listeners.forEach((fn) => fn());
    }
  };

  collectDebug = () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const short = Math.min(w, h);
    const long = Math.max(w, h);
    return {
      duoDevice: isDuoDevice(),
      standalone: isStandalone,
      viewport: `${w}×${h}`,
      aspect: short > 0 ? Number((long / short).toFixed(3)) : 0,
      screen: `${window.screen?.width ?? 0}×${window.screen?.height ?? 0}`,
      insets: readInsets(),
      sideColumn: currentSide ?? 'none',
      camBottom: root.classList.contains('cam-bottom'),
    };
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', evaluate, { once: true });
  }
  evaluate();
  window.addEventListener('resize', evaluate);
  window.addEventListener('orientationchange', () => setTimeout(evaluate, 120));
  window.visualViewport?.addEventListener('resize', evaluate);
}
