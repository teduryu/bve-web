import { formatSecToBveTime, type StationStop } from '../parsers/map/index.ts';
import type {
  PanelBaseConfig,
  PanelConfig,
  PanelDigitalGauge,
  PanelDigitalNumber,
  PanelNeedle,
  PanelPilotLamp,
  PanelTimetable,
} from '../parsers/vehicle/index.ts';
import type { TrainTelemetrySnapshot } from '../sim/index.ts';
import { getExtension, type VirtualFileSystem } from '../vfs/index.ts';

export interface NeedleSpringState {
  angleRad: number;
  angularVel: number;
}

export interface NeedleStopOptions {
  initialAngleRad: number;
  lastAngleRad: number;
  stopPin?: boolean;
  backstop?: boolean;
}

export interface PanelViewportLayout {
  scale: number;
  offsetX: number;
  offsetY: number;
  /** Screen-space X pixel where `[This] Origin` (3D vanishing point) projects */
  vanishingScreenX: number;
  /** Screen-space Y pixel where `[This] Origin` (3D vanishing point) projects */
  vanishingScreenY: number;
  /** Three.js `PerspectiveCamera.setViewOffset` X shift */
  cameraViewOffsetX: number;
  /** Three.js `PerspectiveCamera.setViewOffset` Y shift */
  cameraViewOffsetY: number;
  /** Recommended vertical FOV in degrees derived from `[This] Perspective` */
  cameraFovDeg: number;
}

export interface PanelSubjectContext {
  /** Simulation clock time in seconds since midnight */
  simTimeSec?: number;
  /** True when constant-speed control is active */
  constSpeed?: boolean;
  /** True when holding brake is active */
  holdingBrake?: boolean;
}

export interface CabPanelRenderOptions extends PanelSubjectContext {
  /** Cab brightness multiplier 0.0 (night/tunnel) .. 1.0 (daylight) from `CabIlluminance` */
  cabIlluminance?: number;
  /** Route station stops for `[Timetable]` rendering */
  timetableStops?: readonly StationStop[];
  /** Current train distance (m) for highlighting the active station in `[Timetable]` */
  currentDistanceM?: number;
}

/**
 * Computes BVE `[This]` 2D canvas transform and matching 3D camera vanishing-point frustum offset
 * using `Left`, `Top`, `Right`, `Bottom`, `Center`, `Origin`, `Resolution`, and `Perspective`.
 */
export function computePanelLayout(
  base: PanelBaseConfig,
  viewportW: number,
  viewportH: number,
): PanelViewportLayout {
  const safeW = Math.max(1, viewportW);
  const safeH = Math.max(1, viewportH);
  const res = Number.isFinite(base.resolution) && base.resolution > 0 ? base.resolution : 1024;
  const effRight = base.right === 1024 && base.left === 0 && res !== 1024 ? res : base.right;
  const effBottom =
    base.bottom === 768 && base.top === 0 && res !== 1024 ? Math.round((res * 3) / 4) : base.bottom;
  const panelW = Math.max(1, effRight - base.left);
  const panelH = Math.max(1, effBottom - base.top);
  const scale = Math.max(safeW / panelW, safeH / panelH);

  // Anchor `Center` to viewport center, clamped so `[left..effRight]` x `[top..effBottom]` covers viewport
  const minOffsetX = safeW - effRight * scale;
  const maxOffsetX = -base.left * scale;
  const rawOffsetX = safeW * 0.5 - base.centerX * scale;
  const offsetX = Math.max(minOffsetX, Math.min(maxOffsetX, rawOffsetX));

  const minOffsetY = safeH - effBottom * scale;
  const maxOffsetY = -base.top * scale;
  const rawOffsetY = safeH * 0.5 - base.centerY * scale;
  const offsetY = Math.max(minOffsetY, Math.min(maxOffsetY, rawOffsetY));

  const vanishingScreenX = offsetX + base.originX * scale;
  const vanishingScreenY = offsetY + base.originY * scale;

  // In Three.js setViewOffset(w, h, x, y, w, h), vanishing point lands at (w/2 - x, h/2 - y)
  const cameraViewOffsetX = safeW * 0.5 - vanishingScreenX;
  const cameraViewOffsetY = safeH * 0.5 - vanishingScreenY;

  const persp = Number.isFinite(base.perspective) && base.perspective > 0 ? base.perspective : 1.0;
  const cameraFovDeg = Math.max(20, Math.min(85, 50 / persp));

  return {
    scale,
    offsetX,
    offsetY,
    vanishingScreenX,
    vanishingScreenY,
    cameraViewOffsetX,
    cameraViewOffsetY,
    cameraFovDeg,
  };
}

/**
 * Unconditionally stable analytical closed-form 2nd-order damped harmonic oscillator step.
 * Preserves authentic high-`NaturalFreq` gauge response (e.g. BC/MR `NaturalFreq = 271 rad/s`)
 * and enforces optional `StopPin` / `Backstop` hard mechanical stops.
 */
export function stepNeedleSpring(
  state: NeedleSpringState,
  targetRad: number,
  naturalFreq: number,
  dampingRatio: number,
  dt: number,
  stops?: NeedleStopOptions,
): NeedleSpringState {
  const safeDt = Math.min(0.05, Math.max(0, dt));
  if (safeDt <= 0) return state;

  // NaturalFreq === 0 means instant (rigid) needle response with no spring lag
  if (Number.isFinite(naturalFreq) && naturalFreq <= 0) {
    let angle = targetRad;
    if (stops && (stops.stopPin || stops.backstop)) {
      const lo = Math.min(stops.initialAngleRad, stops.lastAngleRad);
      const hi = Math.max(stops.initialAngleRad, stops.lastAngleRad);
      const dir = stops.lastAngleRad >= stops.initialAngleRad ? 1 : -1;
      if (stops.stopPin) {
        angle = Math.max(lo, Math.min(hi, angle));
      } else if (stops.backstop) {
        if (dir >= 0 && angle < stops.initialAngleRad) angle = stops.initialAngleRad;
        else if (dir < 0 && angle > stops.initialAngleRad) angle = stops.initialAngleRad;
      }
    }
    return { angleRad: angle, angularVel: 0 };
  }

  // Analytical solution is unconditionally stable for all finite wn; no 28 rad/s artificial cap
  const wn = Math.min(2000, Math.max(0.5, Number.isFinite(naturalFreq) ? naturalFreq : 12));
  const zeta = Math.min(2.0, Math.max(0.08, Number.isFinite(dampingRatio) ? dampingRatio : 0.5));

  const x0 = Number.isFinite(state.angleRad) ? state.angleRad - targetRad : 0;
  const v0 = Number.isFinite(state.angularVel) ? state.angularVel : 0;

  let x: number;
  let v: number;

  if (zeta < 0.999) {
    const wd = wn * Math.sqrt(1 - zeta * zeta);
    const decay = Math.exp(-zeta * wn * safeDt);
    const cos = Math.cos(wd * safeDt);
    const sin = Math.sin(wd * safeDt);
    const A = x0;
    const B = (v0 + zeta * wn * x0) / wd;
    x = decay * (A * cos + B * sin);
    v = decay * ((-zeta * wn * A + wd * B) * cos + (-zeta * wn * B - wd * A) * sin);
  } else if (zeta > 1.001) {
    const root = Math.sqrt(zeta * zeta - 1);
    const r1 = -wn * (zeta - root);
    const r2 = -wn * (zeta + root);
    const c1 = (v0 - r2 * x0) / (r1 - r2);
    const c2 = x0 - c1;
    const e1 = Math.exp(r1 * safeDt);
    const e2 = Math.exp(r2 * safeDt);
    x = c1 * e1 + c2 * e2;
    v = c1 * r1 * e1 + c2 * r2 * e2;
  } else {
    const decay = Math.exp(-wn * safeDt);
    const c1 = x0;
    const c2 = v0 + wn * x0;
    x = decay * (c1 + c2 * safeDt);
    v = decay * (c2 - wn * (c1 + c2 * safeDt));
  }

  let angleRad = targetRad + x;
  let angularVel = v;

  if (stops && (stops.stopPin || stops.backstop)) {
    const lo = Math.min(stops.initialAngleRad, stops.lastAngleRad);
    const hi = Math.max(stops.initialAngleRad, stops.lastAngleRad);
    const dir = stops.lastAngleRad >= stops.initialAngleRad ? 1 : -1;

    if (stops.stopPin) {
      if (angleRad < lo) {
        angleRad = lo;
        if (angularVel < 0) angularVel = 0;
      } else if (angleRad > hi) {
        angleRad = hi;
        if (angularVel > 0) angularVel = 0;
      }
    } else if (stops.backstop) {
      if (dir >= 0 && angleRad < stops.initialAngleRad) {
        angleRad = stops.initialAngleRad;
        if (angularVel < 0) angularVel = 0;
      } else if (dir < 0 && angleRad > stops.initialAngleRad) {
        angleRad = stops.initialAngleRad;
        if (angularVel > 0) angularVel = 0;
      }
    }
  }

  return { angleRad, angularVel };
}

/**
 * Maps a `PanelDigitalNumber` subject value to a sprite-strip frame index, or `null` when blank.
 * Preserves negative `reverser` (`-1 -> 0`, `0 -> 1`, `1 -> 2` when `frameCount >= 3`) instead of clamping `-1` to `0`.
 */
export function resolveDigitalNumberFrame(
  subject: string,
  rawVal: number,
  frameCount: number,
): number | null {
  if (frameCount <= 0 || !Number.isFinite(rawVal)) return null;
  const s = subject.trim().toLowerCase();
  if (s === 'reverser' && frameCount >= 3) {
    const mapped = Math.trunc(rawVal) + 1;
    if (mapped < 0 || mapped >= frameCount) return null;
    return mapped;
  }
  const idx = Math.trunc(rawVal);
  if (idx < 0 || idx >= frameCount) return null;
  return idx;
}

/**
 * Quantizes a `PanelDigitalGauge` value by its `Step` interval.
 */
export function quantizeGaugeValue(rawVal: number, min: number, max: number, step: number): number {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  const clamped = Math.max(lo, Math.min(hi, rawVal));
  if (!Number.isFinite(step) || step <= 0) return clamped;
  const steps = Math.floor((clamped - min) / step);
  return Math.max(lo, Math.min(hi, min + steps * step));
}

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.bmp': 'image/bmp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

function hexToRgb(hex: string): [number, number, number] | null {
  const clean = hex.replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function decodeBlobToImage(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Image decode failed'));
    };
    img.src = url;
  });
}

function applyColorKey(img: HTMLImageElement, colorHex: string): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth || img.width;
  canvas.height = img.naturalHeight || img.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  ctx.drawImage(img, 0, 0);

  const rgb = hexToRgb(colorHex);
  if (rgb) {
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = imageData.data;
    const [tr, tg, tb] = rgb;
    // Exact RGB match per BVE5 TransparentColor spec (V-18)
    for (let i = 0; i < d.length; i += 4) {
      if (d[i] === tr && d[i + 1] === tg && d[i + 2] === tb) {
        d[i + 3] = 0;
      }
    }
    ctx.putImageData(imageData, 0, 0);
  }
  return canvas;
}

function extractDecimalDigit(value: number, place: number): number {
  const absInt = Math.floor(Math.abs(value));
  return Math.floor(absInt / place) % 10;
}

/**
 * Evaluates a BVE Instrument Panel `Subject` string into a numeric value.
 * Supports core telemetry, `ats0..255`, clock (`hour`, `min`, `sec`, `ms`),
 * `constspeed`, `holdingbrake`, and split-digit subjects (`kmph100`/`10`/`1`, `sec10`/`1`, etc.).
 */
export function evaluatePanelSubject(
  subject: string,
  t: TrainTelemetrySnapshot,
  extra?: PanelSubjectContext,
): number {
  const s = subject.trim().toLowerCase();
  const simSecRaw = extra?.simTimeSec ?? 0;
  const simSecNorm = ((simSecRaw % 86400) + 86400) % 86400;
  const hour = Math.floor(simSecNorm / 3600) % 24;
  const min = Math.floor((simSecNorm % 3600) / 60);
  const sec = Math.floor(simSecNorm % 60);
  const ms = Math.floor(((simSecRaw % 1) + 1) % 1 * 1000);

  switch (s) {
    case 'true':
      return 1;
    case 'false':
      return 0;
    case 'kmph':
      return Math.abs(t.speedKmh);
    case 'kmph100':
      return extractDecimalDigit(t.speedKmh, 100);
    case 'kmph10':
      return extractDecimalDigit(t.speedKmh, 10);
    case 'kmph1':
      return extractDecimalDigit(t.speedKmh, 1);
    case 'bc':
      return t.bcKpa;
    case 'bc100':
      return extractDecimalDigit(t.bcKpa, 100);
    case 'bc10':
      return extractDecimalDigit(t.bcKpa, 10);
    case 'bc1':
      return extractDecimalDigit(t.bcKpa, 1);
    case 'mr':
      return t.mrKpa;
    case 'mr100':
      return extractDecimalDigit(t.mrKpa, 100);
    case 'mr10':
      return extractDecimalDigit(t.mrKpa, 10);
    case 'mr1':
      return extractDecimalDigit(t.mrKpa, 1);
    case 'er':
      return t.erKpa;
    case 'er100':
      return extractDecimalDigit(t.erKpa, 100);
    case 'er10':
      return extractDecimalDigit(t.erKpa, 10);
    case 'er1':
      return extractDecimalDigit(t.erKpa, 1);
    case 'bp':
      return t.bpKpa;
    case 'bp100':
      return extractDecimalDigit(t.bpKpa, 100);
    case 'bp10':
      return extractDecimalDigit(t.bpKpa, 10);
    case 'bp1':
      return extractDecimalDigit(t.bpKpa, 1);
    case 'sap':
      return t.sapKpa;
    case 'sap100':
      return extractDecimalDigit(t.sapKpa, 100);
    case 'sap10':
      return extractDecimalDigit(t.sapKpa, 10);
    case 'sap1':
      return extractDecimalDigit(t.sapKpa, 1);
    case 'am':
    case 'current':
      return t.currentA;
    case 'power':
      return t.powerNotch;
    case 'brake':
      return t.brakeNotch;
    case 'reverser':
      return t.reverser;
    case 'door':
      return t.doorsClosed ? 1 : 0;
    case 'hour':
      return hour;
    case 'hour10':
      return Math.floor(hour / 10) % 10;
    case 'hour1':
      return hour % 10;
    case 'min':
      return min;
    case 'min10':
      return Math.floor(min / 10) % 10;
    case 'min1':
      return min % 10;
    case 'sec':
      return sec;
    case 'sec10':
      return Math.floor(sec / 10) % 10;
    case 'sec1':
      return sec % 10;
    case 'ms':
      return ms;
    case 'constspeed':
    case 'csc':
      return (extra?.constSpeed ?? t.constSpeedActive) ? 1 : 0;
    case 'holdingbrake':
      return (extra?.holdingBrake ?? t.holdingBrakeActive) ? 1 : 0;
    default: {
      const atsMatch = /^ats(\d+)$/.exec(s);
      if (atsMatch) {
        const idx = Number.parseInt(atsMatch[1]!, 10);
        if (Number.isInteger(idx) && idx >= 0 && t.atsPanel && idx < t.atsPanel.length) {
          return t.atsPanel[idx] ?? 0;
        }
      }
      return 0;
    }
  }
}

/**
 * 2D Canvas overlay renderer for `BveTs Instrument Panel 2.00 / 2.01` with daytime/nighttime
 * `CabIlluminance` blending, `[This]` vanishing-point layout, spring-damper needles,
 * pilot lamps, digital numbers/gauges, `[Timetable]`, and exact BMP color-key transparency.
 */
export class CabPanelRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private panel: PanelConfig | null = null;
  private readonly images = new Map<string, CanvasImageSource | null>();
  private readonly needleStates = new Map<PanelNeedle, NeedleSpringState>();
  private visible = true;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas context unavailable');
    this.ctx = ctx;
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.canvas.style.display = visible ? 'block' : 'none';
  }

  getViewportLayout(viewportW: number, viewportH: number): PanelViewportLayout | null {
    if (!this.visible || !this.panel) return null;
    return computePanelLayout(this.panel.base, viewportW, viewportH);
  }

  private loadGeneration = 0;

  async loadPanel(vfs: VirtualFileSystem, panel: PanelConfig | null): Promise<void> {
    const gen = ++this.loadGeneration;
    this.panel = panel;
    this.images.clear();
    this.needleStates.clear();

    if (!panel) {
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      return;
    }

    const toLoad: Array<{ path: string; transparentColor: string | null }> = [];
    if (panel.base.daytimeImage) {
      toLoad.push({ path: panel.base.daytimeImage, transparentColor: panel.base.transparentColor });
    }
    if (panel.base.nighttimeImage) {
      toLoad.push({ path: panel.base.nighttimeImage, transparentColor: panel.base.transparentColor });
    }
    for (const el of panel.elements) {
      if (el.kind === 'needle') {
        this.needleStates.set(el, {
          angleRad: (el.initialAngleDeg * Math.PI) / 180,
          angularVel: 0,
        });
      }
      if ('daytimeImage' in el && el.daytimeImage) {
        toLoad.push({ path: el.daytimeImage, transparentColor: el.transparentColor });
      }
      if ('nighttimeImage' in el && el.nighttimeImage) {
        toLoad.push({ path: el.nighttimeImage, transparentColor: el.transparentColor });
      }
    }

    const uniqueKeys = new Set<string>();
    await Promise.all(
      toLoad.map(async ({ path, transparentColor }) => {
        const cacheKey = `${path.toLowerCase()}|${transparentColor ?? ''}`;
        if (uniqueKeys.has(cacheKey)) return;
        uniqueKeys.add(cacheKey);
        const img = await this.loadImageFromVfs(vfs, path, transparentColor);
        if (this.loadGeneration !== gen) return;
        this.images.set(cacheKey, img);
      }),
    );
  }

  private async loadImageFromVfs(
    vfs: VirtualFileSystem,
    path: string,
    transparentColor: string | null,
  ): Promise<CanvasImageSource | null> {
    if (!vfs.has(path)) return null;
    const ext = getExtension(path);
    const mime = MIME_BY_EXT[ext];
    if (!mime) return null;
    try {
      const bytes = await vfs.readBytes(path);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const img = await decodeBlobToImage(new Blob([copy], { type: mime }));
      if (transparentColor) {
        return applyColorKey(img, transparentColor);
      }
      return img;
    } catch {
      return null;
    }
  }

  private getImage(path: string | null, transparentColor: string | null): CanvasImageSource | null {
    if (!path) return null;
    return this.images.get(`${path.toLowerCase()}|${transparentColor ?? ''}`) ?? null;
  }

  private drawDayNight(
    ctx: CanvasRenderingContext2D,
    dayImg: CanvasImageSource | null,
    nightImg: CanvasImageSource | null,
    cabIlluminance: number,
    drawFn: (img: CanvasImageSource) => void,
  ): void {
    const illum = Math.max(0, Math.min(1, cabIlluminance));
    if (dayImg && nightImg) {
      if (illum >= 0.999) {
        drawFn(dayImg);
      } else if (illum <= 0.001) {
        drawFn(nightImg);
      } else {
        drawFn(dayImg);
        const prevAlpha = ctx.globalAlpha;
        ctx.globalAlpha = prevAlpha * (1 - illum);
        drawFn(nightImg);
        ctx.globalAlpha = prevAlpha;
      }
    } else if (dayImg) {
      if (illum < 0.999 && 'filter' in ctx) {
        const prevFilter = ctx.filter;
        const brightness = 0.25 + 0.75 * illum;
        ctx.filter = `brightness(${brightness.toFixed(3)})`;
        drawFn(dayImg);
        ctx.filter = prevFilter;
      } else {
        drawFn(dayImg);
      }
    } else if (nightImg) {
      drawFn(nightImg);
    }
  }

  render(telemetry: TrainTelemetrySnapshot, dt: number, options?: CabPanelRenderOptions): void {
    const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;
    const parent = this.canvas.parentElement;
    let cssW = this.canvas.width / dpr;
    let cssH = this.canvas.height / dpr;
    if (parent) {
      const w = parent.clientWidth;
      const h = parent.clientHeight;
      if (w > 0 && h > 0) {
        cssW = w;
        cssH = h;
        const targetW = Math.round(w * dpr);
        const targetH = Math.round(h * dpr);
        if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
          this.canvas.width = targetW;
          this.canvas.height = targetH;
        }
      }
    }

    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    if (!this.visible || !this.panel) return;

    const base = this.panel.base;
    const layout = computePanelLayout(base, cssW, cssH);
    const cabIlluminance = options?.cabIlluminance ?? 1.0;

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.translate(layout.offsetX, layout.offsetY);
    ctx.scale(layout.scale, layout.scale);

    const safeDt = Math.min(0.05, Math.max(0, dt));

    // 1. Negative-layer elements behind `[This]` (V-15)
    for (const el of this.panel.elements) {
      if (el.layer >= 0) break;
      this.drawElement(ctx, el, telemetry, safeDt, cabIlluminance, options);
    }

    // 2. Base cab panel image `[This]` (layer 0) with daytime/nighttime blend (V-01)
    const baseDay = this.getImage(base.daytimeImage, base.transparentColor);
    const baseNight = this.getImage(base.nighttimeImage, base.transparentColor);
    this.drawDayNight(ctx, baseDay, baseNight, cabIlluminance, (img) => {
      ctx.drawImage(img, 0, 0);
    });

    // 3. Layer >= 0 elements
    for (const el of this.panel.elements) {
      if (el.layer < 0) continue;
      this.drawElement(ctx, el, telemetry, safeDt, cabIlluminance, options);
    }

    ctx.restore();
  }

  private drawElement(
    ctx: CanvasRenderingContext2D,
    el: PanelConfig['elements'][number],
    telemetry: TrainTelemetrySnapshot,
    safeDt: number,
    cabIlluminance: number,
    options?: CabPanelRenderOptions,
  ): void {
    if (el.kind === 'pilot_lamp') {
      this.drawPilotLamp(ctx, el, telemetry, cabIlluminance, options);
    } else if (el.kind === 'needle') {
      this.drawNeedle(ctx, el, telemetry, safeDt, cabIlluminance, options);
    } else if (el.kind === 'digital_number') {
      this.drawDigitalNumber(ctx, el, telemetry, cabIlluminance, options);
    } else if (el.kind === 'digital_gauge') {
      this.drawDigitalGauge(ctx, el, telemetry, options);
    } else if (el.kind === 'timetable') {
      this.drawTimetable(ctx, el, cabIlluminance, options);
    }
  }

  private drawPilotLamp(
    ctx: CanvasRenderingContext2D,
    el: PanelPilotLamp,
    telemetry: TrainTelemetrySnapshot,
    cabIlluminance: number,
    options?: CabPanelRenderOptions,
  ): void {
    const val = evaluatePanelSubject(el.subject, telemetry, options);
    if (val === 0) return;
    const dayImg = this.getImage(el.daytimeImage, el.transparentColor);
    const nightImg = this.getImage(el.nighttimeImage, el.transparentColor);
    this.drawDayNight(ctx, dayImg, nightImg, cabIlluminance, (img) => {
      ctx.drawImage(img, el.x, el.y);
    });
  }

  private drawNeedle(
    ctx: CanvasRenderingContext2D,
    el: PanelNeedle,
    telemetry: TrainTelemetrySnapshot,
    dt: number,
    cabIlluminance: number,
    options?: CabPanelRenderOptions,
  ): void {
    const rawVal = evaluatePanelSubject(el.subject, telemetry, options);
    const span = el.maximum - el.minimum;
    const norm = span !== 0 ? Math.max(0, Math.min(1, (rawVal - el.minimum) / span)) : 0;
    const initialRad = (el.initialAngleDeg * Math.PI) / 180;
    const lastRad = (el.lastAngleDeg * Math.PI) / 180;
    const targetRad = initialRad + (lastRad - initialRad) * norm;

    const prev = this.needleStates.get(el) ?? { angleRad: targetRad, angularVel: 0 };
    const st = stepNeedleSpring(prev, targetRad, el.naturalFreq, el.dampingRatio, dt, {
      initialAngleRad: initialRad,
      lastAngleRad: lastRad,
      stopPin: el.stopPin,
      backstop: el.backstop,
    });
    this.needleStates.set(el, st);

    const dayImg = this.getImage(el.daytimeImage, el.transparentColor);
    const nightImg = this.getImage(el.nighttimeImage, el.transparentColor);
    ctx.save();
    ctx.translate(el.x, el.y);
    if (el.tiltDeg !== 0) {
      const tiltScaleY = Math.max(0.1, Math.cos((el.tiltDeg * Math.PI) / 180));
      ctx.scale(1, tiltScaleY);
    }
    ctx.rotate(st.angleRad);

    if (dayImg || nightImg) {
      this.drawDayNight(ctx, dayImg, nightImg, cabIlluminance, (img) => {
        const iw = img instanceof HTMLImageElement ? img.naturalWidth : (img as HTMLCanvasElement).width;
        const ih = img instanceof HTMLImageElement ? img.naturalHeight : (img as HTMLCanvasElement).height;
        const ox = el.originX ?? iw * 0.5;
        const oy = el.originY ?? ih * 0.5;
        const naturalTipDist = Math.max(1, oy);
        const needleScale = el.radius > 0 && el.originY !== null ? el.radius / naturalTipDist : 1;
        ctx.save();
        ctx.scale(needleScale, needleScale);
        ctx.drawImage(img, -ox, -oy);
        ctx.restore();
      });
    } else {
      ctx.strokeStyle = 'rgba(15, 23, 42, 0.75)';
      ctx.fillStyle = 'rgba(15, 23, 42, 0.65)';
      ctx.beginPath();
      ctx.arc(0, 0, el.radius + 8, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = el.color;
      ctx.beginPath();
      ctx.moveTo(0, 12);
      ctx.lineTo(0, -el.radius);
      ctx.stroke();
      ctx.fillStyle = el.color;
      ctx.beginPath();
      ctx.arc(0, 0, 6, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }

  private drawDigitalNumber(
    ctx: CanvasRenderingContext2D,
    el: PanelDigitalNumber,
    telemetry: TrainTelemetrySnapshot,
    cabIlluminance: number,
    options?: CabPanelRenderOptions,
  ): void {
    const dayImg = this.getImage(el.daytimeImage, el.transparentColor);
    const nightImg = this.getImage(el.nighttimeImage, el.transparentColor);
    const refImg = dayImg ?? nightImg;
    if (!refImg) return;
    const ih = refImg instanceof HTMLImageElement ? refImg.naturalHeight : (refImg as HTMLCanvasElement).height;
    const stepH = Math.min(el.interval, Math.max(1, ih));
    const frameCount = Math.max(1, Math.floor(ih / stepH));
    const rawVal = evaluatePanelSubject(el.subject, telemetry, options);
    const idx = resolveDigitalNumberFrame(el.subject, rawVal, frameCount);
    if (idx === null) return;

    this.drawDayNight(ctx, dayImg, nightImg, cabIlluminance, (img) => {
      const imgW = img instanceof HTMLImageElement ? img.naturalWidth : (img as HTMLCanvasElement).width;
      const imgH = img instanceof HTMLImageElement ? img.naturalHeight : (img as HTMLCanvasElement).height;
      const sy = Math.min(idx * stepH, Math.max(0, imgH - 1));
      const sh = Math.min(stepH, Math.max(1, imgH - sy));
      ctx.drawImage(img, 0, sy, imgW, sh, el.x, el.y, imgW, sh);
    });
  }

  private drawDigitalGauge(
    ctx: CanvasRenderingContext2D,
    el: PanelDigitalGauge,
    telemetry: TrainTelemetrySnapshot,
    options?: CabPanelRenderOptions,
  ): void {
    const rawVal = evaluatePanelSubject(el.subject, telemetry, options);
    const quantized = quantizeGaugeValue(rawVal, el.minimum, el.maximum, el.step);
    const span = el.maximum - el.minimum;
    const norm = span !== 0 ? Math.max(0, Math.min(1, (quantized - el.minimum) / span)) : 0;
    const startRad = ((el.initialAngleDeg - 90) * Math.PI) / 180;
    const endRad = ((el.initialAngleDeg + (el.lastAngleDeg - el.initialAngleDeg) * norm - 90) * Math.PI) / 180;

    ctx.save();
    ctx.strokeStyle = el.color;
    ctx.lineWidth = Math.max(2, Math.min(8, el.radius * 0.14));
    ctx.beginPath();
    ctx.arc(el.x, el.y, el.radius, startRad, endRad, endRad < startRad);
    ctx.stroke();
    ctx.restore();
  }

  private drawTimetable(
    ctx: CanvasRenderingContext2D,
    el: PanelTimetable,
    cabIlluminance: number,
    options?: CabPanelRenderOptions,
  ): void {
    const dayImg = this.getImage(el.daytimeImage, el.transparentColor);
    const nightImg = this.getImage(el.nighttimeImage, el.transparentColor);

    if (dayImg || nightImg) {
      this.drawDayNight(ctx, dayImg, nightImg, cabIlluminance, (img) => {
        ctx.drawImage(img, el.x, el.y, el.width, el.height);
      });
      return;
    }

    const stops = options?.timetableStops;
    if (!stops || stops.length === 0) return;

    const illum = Math.max(0, Math.min(1, cabIlluminance));
    ctx.save();
    ctx.beginPath();
    ctx.rect(el.x, el.y, el.width, el.height);
    ctx.clip();
    ctx.fillStyle = illum < 0.5 ? 'rgba(20, 26, 36, 0.88)' : 'rgba(248, 250, 252, 0.92)';
    ctx.strokeStyle = illum < 0.5 ? '#475569' : '#334155';
    ctx.lineWidth = 1.5;
    ctx.fillRect(el.x, el.y, el.width, el.height);
    ctx.strokeRect(el.x, el.y, el.width, el.height);

    const curDist = options?.currentDistanceM ?? 0;
    let startIdx = stops.findIndex((s) => s.distance >= curDist - 30);
    if (startIdx < 0) startIdx = Math.max(0, stops.length - 6);
    const rowH = 18;
    const maxRows = Math.max(1, Math.floor((el.height - 20) / rowH));
    const slice = stops.slice(startIdx, startIdx + maxRows);

    ctx.font = 'bold 11px sans-serif';
    ctx.fillStyle = illum < 0.5 ? '#e2e8f0' : '#0f172a';
    ctx.fillText('運転時刻表', el.x + 6, el.y + 14);

    ctx.font = '10px monospace';
    slice.forEach((st, idx) => {
      const y = el.y + 30 + idx * rowH;
      const isNext = idx === 0;
      if (isNext) {
        ctx.fillStyle = illum < 0.5 ? 'rgba(56, 189, 248, 0.22)' : 'rgba(14, 165, 233, 0.18)';
        ctx.fillRect(el.x + 2, y - 11, el.width - 4, rowH - 2);
      }
      ctx.fillStyle = st.isPass ? '#94a3b8' : illum < 0.5 ? '#f1f5f9' : '#0f172a';
      const depStr =
        st.departureTimeSec !== null
          ? formatSecToBveTime(st.departureTimeSec)
          : st.arrivalTimeSec !== null
            ? formatSecToBveTime(st.arrivalTimeSec)
            : st.isPass
              ? '通過'
              : '--:--:--';
      const padX = 6;
      const depWidth = ctx.measureText(depStr).width;
      const maxNameWidth = Math.max(0, el.width - padX * 2 - depWidth - 6);
      if (maxNameWidth > 4) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(el.x + padX, y - 12, maxNameWidth, rowH);
        ctx.clip();
        ctx.textAlign = 'left';
        ctx.fillText(st.name, el.x + padX, y, maxNameWidth);
        ctx.restore();
      }
      ctx.textAlign = 'right';
      ctx.fillText(depStr, el.x + el.width - padX, y);
      ctx.textAlign = 'left';
    });
    ctx.restore();
  }
}
