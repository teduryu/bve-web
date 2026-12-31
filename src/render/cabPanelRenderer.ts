import type {
  PanelConfig,
  PanelDigitalGauge,
  PanelDigitalNumber,
  PanelNeedle,
  PanelPilotLamp,
} from '../parsers/vehicle/index.ts';
import type { TrainTelemetrySnapshot } from '../sim/index.ts';
import { getExtension, type VirtualFileSystem } from '../vfs/index.ts';

interface NeedleSpringState {
  angleRad: number;
  angularVel: number;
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
    for (let i = 0; i < d.length; i += 4) {
      if (
        Math.abs(d[i]! - tr) <= 4 &&
        Math.abs(d[i + 1]! - tg) <= 4 &&
        Math.abs(d[i + 2]! - tb) <= 4
      ) {
        d[i + 3] = 0;
      }
    }
    ctx.putImageData(imageData, 0, 0);
  }
  return canvas;
}

/**
 * Evaluates a BVE Instrument Panel `Subject` string into a numeric value.
 */
export function evaluatePanelSubject(subject: string, t: TrainTelemetrySnapshot): number {
  const s = subject.trim().toLowerCase();
  switch (s) {
    case 'true':
      return 1;
    case 'false':
      return 0;
    case 'kmph':
      return Math.abs(t.speedKmh);
    case 'bc':
      return t.bcKpa;
    case 'mr':
      return t.mrKpa;
    case 'er':
    case 'bp':
      return Math.max(0, 490 - t.bcKpa * 0.4);
    case 'sap':
      return t.bcKpa;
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
    default:
      return 0;
  }
}

/**
 * 2D Canvas overlay renderer for `BveTs Instrument Panel 2.00 / 2.01` with spring-damper needles,
 * pilot lamps, digital numbers/gauges, and optional BMP color-key transparency.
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

  async loadPanel(vfs: VirtualFileSystem, panel: PanelConfig | null): Promise<void> {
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
    }

    const uniqueKeys = new Set<string>();
    await Promise.all(
      toLoad.map(async ({ path, transparentColor }) => {
        const cacheKey = `${path.toLowerCase()}|${transparentColor ?? ''}`;
        if (uniqueKeys.has(cacheKey)) return;
        uniqueKeys.add(cacheKey);
        const img = await this.loadImageFromVfs(vfs, path, transparentColor);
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

  render(telemetry: TrainTelemetrySnapshot, dt: number): void {
    const parent = this.canvas.parentElement;
    if (parent) {
      const w = parent.clientWidth;
      const h = parent.clientHeight;
      if (w > 0 && h > 0 && (this.canvas.width !== w || this.canvas.height !== h)) {
        this.canvas.width = w;
        this.canvas.height = h;
      }
    }

    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    if (!this.visible || !this.panel) return;

    const base = this.panel.base;
    const panelW = Math.max(1, base.right - base.left);
    const panelH = Math.max(1, base.bottom - base.top);
    const scale = Math.min(this.canvas.width / panelW, this.canvas.height / panelH);
    const drawW = panelW * scale;
    const drawH = panelH * scale;
    const offsetX = (this.canvas.width - drawW) * 0.5 - base.left * scale;
    const offsetY = this.canvas.height - drawH - base.top * scale;

    ctx.save();
    ctx.translate(offsetX, offsetY);
    ctx.scale(scale, scale);

    // 1. Base cab panel image ([This])
    const baseImg = this.getImage(base.daytimeImage, base.transparentColor);
    if (baseImg) {
      ctx.drawImage(baseImg, 0, 0);
    }

    // 2. Layered elements
    const safeDt = Math.min(0.05, Math.max(0.001, dt));
    for (const el of this.panel.elements) {
      if (el.kind === 'pilot_lamp') {
        this.drawPilotLamp(ctx, el, telemetry);
      } else if (el.kind === 'needle') {
        this.drawNeedle(ctx, el, telemetry, safeDt);
      } else if (el.kind === 'digital_number') {
        this.drawDigitalNumber(ctx, el, telemetry);
      } else if (el.kind === 'digital_gauge') {
        this.drawDigitalGauge(ctx, el, telemetry);
      }
    }

    ctx.restore();
  }

  private drawPilotLamp(
    ctx: CanvasRenderingContext2D,
    el: PanelPilotLamp,
    telemetry: TrainTelemetrySnapshot,
  ): void {
    const val = evaluatePanelSubject(el.subject, telemetry);
    if (val === 0) return;
    const img = this.getImage(el.daytimeImage, el.transparentColor);
    if (img) {
      ctx.drawImage(img, el.x, el.y);
    }
  }

  private drawNeedle(
    ctx: CanvasRenderingContext2D,
    el: PanelNeedle,
    telemetry: TrainTelemetrySnapshot,
    dt: number,
  ): void {
    const rawVal = evaluatePanelSubject(el.subject, telemetry);
    const span = el.maximum - el.minimum;
    const norm = span !== 0 ? Math.max(0, Math.min(1, (rawVal - el.minimum) / span)) : 0;
    const targetDeg = el.initialAngleDeg + (el.lastAngleDeg - el.initialAngleDeg) * norm;
    const targetRad = (targetDeg * Math.PI) / 180;

    // 2nd-order spring-damper needle physics
    const st = this.needleStates.get(el) ?? { angleRad: targetRad, angularVel: 0 };
    const subSteps = 2;
    const subDt = dt / subSteps;
    const wn = el.naturalFreq;
    const zeta = el.dampingRatio;
    for (let i = 0; i < subSteps; i++) {
      const acc = -2 * zeta * wn * st.angularVel - wn * wn * (st.angleRad - targetRad);
      st.angularVel += acc * subDt;
      st.angleRad += st.angularVel * subDt;
    }
    this.needleStates.set(el, st);

    const img = this.getImage(el.daytimeImage, el.transparentColor);
    ctx.save();
    ctx.translate(el.x, el.y);
    ctx.rotate(st.angleRad);

    if (img) {
      const iw = img instanceof HTMLImageElement ? img.naturalWidth : (img as HTMLCanvasElement).width;
      const ih = img instanceof HTMLImageElement ? img.naturalHeight : (img as HTMLCanvasElement).height;
      const ox = el.originX ?? iw * 0.5;
      const oy = el.originY ?? ih * 0.5;
      // Scale needle image so tip radius matches el.radius when origin is defined
      const naturalTipDist = Math.max(1, oy);
      const needleScale = el.radius > 0 && el.originY !== null ? el.radius / naturalTipDist : 1;
      ctx.scale(needleScale, needleScale);
      ctx.drawImage(img, -ox, -oy);
    } else {
      // Fallback vector speedometer needle (used by synthetic minimal-route fixture)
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
  ): void {
    const img = this.getImage(el.daytimeImage, el.transparentColor);
    if (!img) return;
    const iw = img instanceof HTMLImageElement ? img.naturalWidth : (img as HTMLCanvasElement).width;
    const ih = img instanceof HTMLImageElement ? img.naturalHeight : (img as HTMLCanvasElement).height;
    const val = Math.max(0, Math.floor(evaluatePanelSubject(el.subject, telemetry)));
    const frameCount = Math.max(1, Math.floor(ih / el.interval));
    const idx = Math.min(frameCount - 1, val);
    ctx.drawImage(img, 0, idx * el.interval, iw, el.interval, el.x, el.y, iw, el.interval);
  }

  private drawDigitalGauge(
    ctx: CanvasRenderingContext2D,
    el: PanelDigitalGauge,
    telemetry: TrainTelemetrySnapshot,
  ): void {
    const rawVal = evaluatePanelSubject(el.subject, telemetry);
    const span = el.maximum - el.minimum;
    const norm = span !== 0 ? Math.max(0, Math.min(1, (rawVal - el.minimum) / span)) : 0;
    const startRad = ((el.initialAngleDeg - 90) * Math.PI) / 180;
    const endRad = ((el.initialAngleDeg + (el.lastAngleDeg - el.initialAngleDeg) * norm - 90) * Math.PI) / 180;

    ctx.save();
    ctx.strokeStyle = el.color;
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.arc(el.x, el.y, el.radius, startRad, endRad, endRad < startRad);
    ctx.stroke();
    ctx.restore();
  }
}
