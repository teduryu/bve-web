import { resolveRelativePath } from '../../vfs/index.ts';
import { getDataStartLineIndex, parseBveHeaderLine } from '../map/lists.ts';
import type {
  PanelBaseConfig,
  PanelConfig,
  PanelDigitalGauge,
  PanelDigitalNumber,
  PanelElement,
  PanelNeedle,
  PanelPilotLamp,
  PanelTimetable,
} from './types.ts';

function parsePair(raw: string, defA: number, defB: number): [number, number] {
  const tokens = raw.split(',').map((s) => s.trim());
  const a = tokens[0] !== undefined && tokens[0] !== '' ? Number(tokens[0]) : Number.NaN;
  const b = tokens[1] !== undefined && tokens[1] !== '' ? Number(tokens[1]) : Number.NaN;
  return [
    Number.isFinite(a) ? a : defA,
    Number.isFinite(b) ? b : defB,
  ];
}

function parseNum(raw: string, fallback: number): number {
  const n = Number(raw.trim());
  return Number.isFinite(n) ? n : fallback;
}

function parseBool(raw: string | undefined, fallback = false): boolean {
  if (!raw) return fallback;
  const low = raw.trim().toLowerCase();
  if (low === 'true' || low === '1' || low === 'yes') return true;
  if (low === 'false' || low === '0' || low === 'no') return false;
  return fallback;
}

function normalizeOptionalColor(raw: string): string | null {
  const clean = raw.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{6}$/.test(clean)) return `#${clean}`;
  return null;
}

function normalizeColor(raw: string, fallback = '#e2e8f0'): string {
  return normalizeOptionalColor(raw) ?? fallback;
}

function resolveImg(panelPath: string, rel: string): string | null {
  const trimmed = rel.trim();
  if (!trimmed) return null;
  return resolveRelativePath(panelPath, trimmed);
}

/**
 * Strips `;` and `#` inline comments from a panel value while preserving leading `#RRGGBB` hex colors.
 */
function stripPanelValueComment(rawVal: string): string {
  const noSemi = rawVal.split(';')[0] ?? '';
  // Strip `#` comment unless it starts a 6-digit hex color at the beginning of the value
  const trimmed = noSemi.trim();
  if (/^#[0-9a-fA-F]{6}\b/.test(trimmed)) {
    const restIdx = trimmed.indexOf('#', 7);
    return (restIdx >= 0 ? trimmed.slice(0, restIdx) : trimmed).trim();
  }
  const hashIdx = trimmed.indexOf('#');
  return (hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed).trim();
}

/**
 * Parses `BveTs Instrument Panel 2.00 / 2.01` INI config (`[This]`, `[PilotLamp]`, `[Needle]`,
 * `[DigitalNumber]`, `[DigitalGauge]`, `[Timetable]`).
 */
export function parsePanelText(text: string, panelPath: string): PanelConfig {
  const base: PanelBaseConfig = {
    resolution: 1024,
    left: 0,
    top: 0,
    right: 1024,
    bottom: 768,
    centerX: 512,
    centerY: 384,
    originX: 512,
    originY: 384,
    perspective: 1.0,
    daytimeImage: null,
    nighttimeImage: null,
    transparentColor: null,
  };

  const elements: PanelElement[] = [];
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const header = parseBveHeaderLine(lines[0] ?? '');

  let section = '';
  let currentProps: Record<string, string> = {};

  function flushSection(): void {
    if (!section) return;

    if (section === 'this') {
      if (currentProps.resolution) base.resolution = Math.max(1, parseNum(currentProps.resolution, 1024));
      if (currentProps.left) base.left = parseNum(currentProps.left, 0);
      if (currentProps.top) base.top = parseNum(currentProps.top, 0);
      if (currentProps.right) base.right = parseNum(currentProps.right, 1024);
      if (currentProps.bottom) base.bottom = parseNum(currentProps.bottom, 768);
      if (currentProps.center) {
        [base.centerX, base.centerY] = parsePair(currentProps.center, 512, 384);
      }
      if (currentProps.origin) {
        [base.originX, base.originY] = parsePair(currentProps.origin, 512, 384);
      }
      if (currentProps.perspective) base.perspective = parseNum(currentProps.perspective, 1.0);
      if (currentProps.daytimeimage) base.daytimeImage = resolveImg(panelPath, currentProps.daytimeimage);
      if (currentProps.nighttimeimage) base.nighttimeImage = resolveImg(panelPath, currentProps.nighttimeimage);
      if (currentProps.transparentcolor) base.transparentColor = normalizeOptionalColor(currentProps.transparentcolor);
    } else if (section === 'pilotlamp') {
      const [x, y] = parsePair(currentProps.location ?? '0,0', 0, 0);
      const lamp: PanelPilotLamp = {
        kind: 'pilot_lamp',
        subject: (currentProps.subject ?? 'true').trim().toLowerCase(),
        x,
        y,
        daytimeImage: currentProps.daytimeimage ? resolveImg(panelPath, currentProps.daytimeimage) : null,
        nighttimeImage: currentProps.nighttimeimage ? resolveImg(panelPath, currentProps.nighttimeimage) : null,
        transparentColor: currentProps.transparentcolor ? normalizeOptionalColor(currentProps.transparentcolor) : null,
        layer: Math.trunc(parseNum(currentProps.layer ?? '0', 0)),
      };
      elements.push(lamp);
    } else if (section === 'needle') {
      const [x, y] = parsePair(currentProps.location ?? '0,0', 0, 0);
      let originX: number | null = null;
      let originY: number | null = null;
      if (currentProps.origin) {
        [originX, originY] = parsePair(currentProps.origin, 0, 0);
      }
      const needle: PanelNeedle = {
        kind: 'needle',
        subject: (currentProps.subject ?? 'kmph').trim().toLowerCase(),
        x,
        y,
        originX,
        originY,
        radius: parseNum(currentProps.radius ?? '60', 60),
        initialAngleDeg: parseNum(currentProps.initialangle ?? '-120', -120),
        lastAngleDeg: parseNum(currentProps.lastangle ?? '120', 120),
        minimum: parseNum(currentProps.minimum ?? '0', 0),
        maximum: parseNum(currentProps.maximum ?? '120', 120),
        naturalFreq: Math.max(0, parseNum(currentProps.naturalfreq ?? '14', 14)),
        dampingRatio: Math.max(0.1, parseNum(currentProps.dampingratio ?? '0.7', 0.7)),
        stopPin: parseBool(currentProps.stoppin, false),
        backstop: parseBool(currentProps.backstop, false),
        tiltDeg: parseNum(currentProps.tilt ?? '0', 0),
        color: currentProps.color ? normalizeColor(currentProps.color, '#f8fafc') : '#f8fafc',
        daytimeImage: currentProps.daytimeimage ? resolveImg(panelPath, currentProps.daytimeimage) : null,
        nighttimeImage: currentProps.nighttimeimage ? resolveImg(panelPath, currentProps.nighttimeimage) : null,
        transparentColor: currentProps.transparentcolor ? normalizeOptionalColor(currentProps.transparentcolor) : null,
        layer: Math.trunc(parseNum(currentProps.layer ?? '0', 0)),
      };
      elements.push(needle);
    } else if (section === 'digitalnumber') {
      const [x, y] = parsePair(currentProps.location ?? '0,0', 0, 0);
      const dig: PanelDigitalNumber = {
        kind: 'digital_number',
        subject: (currentProps.subject ?? '').trim().toLowerCase(),
        x,
        y,
        interval: Math.max(1, parseNum(currentProps.interval ?? '24', 24)),
        daytimeImage: currentProps.daytimeimage ? resolveImg(panelPath, currentProps.daytimeimage) : null,
        nighttimeImage: currentProps.nighttimeimage ? resolveImg(panelPath, currentProps.nighttimeimage) : null,
        transparentColor: currentProps.transparentcolor ? normalizeOptionalColor(currentProps.transparentcolor) : null,
        layer: Math.trunc(parseNum(currentProps.layer ?? '0', 0)),
      };
      elements.push(dig);
    } else if (section === 'digitalgauge') {
      const [x, y] = parsePair(currentProps.location ?? '0,0', 0, 0);
      const gauge: PanelDigitalGauge = {
        kind: 'digital_gauge',
        subject: (currentProps.subject ?? 'kmph').trim().toLowerCase(),
        x,
        y,
        radius: parseNum(currentProps.radius ?? '50', 50),
        initialAngleDeg: parseNum(currentProps.initialangle ?? '-120', -120),
        lastAngleDeg: parseNum(currentProps.lastangle ?? '120', 120),
        minimum: parseNum(currentProps.minimum ?? '0', 0),
        maximum: parseNum(currentProps.maximum ?? '120', 120),
        step: Math.max(0, parseNum(currentProps.step ?? '2', 2)),
        color: currentProps.color ? normalizeColor(currentProps.color, '#38bdf8') : '#38bdf8',
        layer: Math.trunc(parseNum(currentProps.layer ?? '0', 0)),
      };
      elements.push(gauge);
    } else if (section === 'timetable') {
      const [x, y] = parsePair(currentProps.location ?? '0,0', 0, 0);
      const tt: PanelTimetable = {
        kind: 'timetable',
        x,
        y,
        width: Math.max(32, parseNum(currentProps.width ?? '180', 180)),
        height: Math.max(32, parseNum(currentProps.height ?? '240', 240)),
        daytimeImage: currentProps.daytimeimage ? resolveImg(panelPath, currentProps.daytimeimage) : null,
        nighttimeImage: currentProps.nighttimeimage ? resolveImg(panelPath, currentProps.nighttimeimage) : null,
        transparentColor: currentProps.transparentcolor ? normalizeOptionalColor(currentProps.transparentcolor) : null,
        layer: Math.trunc(parseNum(currentProps.layer ?? '0', 0)),
      };
      elements.push(tt);
    }
  }

  for (let i = getDataStartLineIndex(lines); i < lines.length; i++) {
    const raw = lines[i]!.trim();
    if (!raw || raw.startsWith(';') || raw.startsWith('#')) continue;

    const headerCandidate = (raw.split(';')[0] ?? '').split('#')[0]!.trim();
    if (headerCandidate.startsWith('[') && headerCandidate.endsWith(']')) {
      flushSection();
      section = headerCandidate.slice(1, -1).trim().toLowerCase();
      currentProps = {};
      continue;
    }

    const eqIdx = raw.indexOf('=');
    if (eqIdx === -1) continue;
    const key = raw.slice(0, eqIdx).trim().toLowerCase();
    const val = stripPanelValueComment(raw.slice(eqIdx + 1));
    currentProps[key] = val;
  }

  flushSection();
  elements.sort((a, b) => a.layer - b.layer);

  return { header, base, elements };
}
