export interface WeightedPath {
  path: string;
  weight: number;
}

export interface ParsedScenario {
  header: string;
  title: string;
  routeTitle: string;
  vehicleTitle: string;
  author: string;
  comment: string;
  image: string | null;
  routes: WeightedPath[];
  vehicles: WeightedPath[];
}

export interface ParsedVehicleConfig {
  header: string;
  performanceCurve: string | null;
  parameters: string | null;
  panel: string | null;
  sound: string | null;
  motorNoise: string | null;
  /** Legacy BVE 5.0–5.7 (`Bvets Vehicle 0.03` / `1.00`) `Ats = ...` key */
  ats: string | null;
  ats32: string | null;
  ats64: string | null;
}

function stripComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' || ch === ';') {
      return line.slice(0, i).trim();
    }
  }
  return line.trim();
}

export function parseWeightedPaths(value: string): WeightedPath[] {
  const results: WeightedPath[] = [];
  for (const raw of value.split('|')) {
    const part = raw.trim();
    if (!part) continue;
    const starIdx = part.lastIndexOf('*');
    if (starIdx !== -1) {
      const weightToken = part.slice(starIdx + 1).trim();
      const maybeWeight = weightToken !== '' ? Number(weightToken) : Number.NaN;
      if (Number.isFinite(maybeWeight)) {
        if (maybeWeight > 0) {
          results.push({
            path: part.slice(0, starIdx).trim(),
            weight: maybeWeight,
          });
        }
        continue;
      }
    }
    results.push({ path: part, weight: 1 });
  }
  return results;
}

/**
 * Selects a `WeightedPath` entry using BVE scenario `*weight |` weighted randomization.
 * Accepts an optional `rng` (`[0, 1)`) for deterministic testing.
 */
export function selectWeightedPath(
  paths: readonly WeightedPath[],
  rng: () => number = Math.random,
): WeightedPath | null {
  if (paths.length === 0) return null;
  if (paths.length === 1) return paths[0]!;

  let totalWeight = 0;
  for (const entry of paths) {
    if (Number.isFinite(entry.weight) && entry.weight > 0) {
      totalWeight += entry.weight;
    }
  }
  if (totalWeight <= 0) return paths[0]!;

  const u = Math.max(0, Math.min(0.999999999999, rng()));
  let threshold = u * totalWeight;
  for (const entry of paths) {
    const w = Number.isFinite(entry.weight) && entry.weight > 0 ? entry.weight : 0;
    if (w <= 0) continue;
    threshold -= w;
    if (threshold < 0) return entry;
  }
  return paths[paths.length - 1]!;
}

export function isScenarioHeader(text: string): boolean {
  const firstLine = text.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0]?.trim() ?? '';
  return /^bvets\s+scenario\s+/i.test(firstLine);
}

export function parseScenarioText(text: string): ParsedScenario {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const header = lines[0]?.trim() ?? '';
  const result: ParsedScenario = {
    header,
    title: '',
    routeTitle: '',
    vehicleTitle: '',
    author: '',
    comment: '',
    image: null,
    routes: [],
    vehicles: [],
  };

  for (let i = 1; i < lines.length; i++) {
    const clean = stripComment(lines[i]!);
    if (!clean) continue;
    const eqIdx = clean.indexOf('=');
    if (eqIdx === -1) continue;
    const key = clean.slice(0, eqIdx).trim().toLowerCase();
    const val = clean.slice(eqIdx + 1).trim();

    switch (key) {
      case 'title':
        result.title = val;
        break;
      case 'routetitle':
        result.routeTitle = val;
        break;
      case 'vehicletitle':
        result.vehicleTitle = val;
        break;
      case 'author':
        result.author = val;
        break;
      case 'comment':
        result.comment = val;
        break;
      case 'image':
        result.image = val || null;
        break;
      case 'route':
        result.routes = parseWeightedPaths(val);
        break;
      case 'vehicle':
        result.vehicles = parseWeightedPaths(val);
        break;
      default:
        break;
    }
  }

  return result;
}

export function parseVehicleConfigText(text: string): ParsedVehicleConfig {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const header = lines[0]?.trim() ?? '';
  const result: ParsedVehicleConfig = {
    header,
    performanceCurve: null,
    parameters: null,
    panel: null,
    sound: null,
    motorNoise: null,
    ats: null,
    ats32: null,
    ats64: null,
  };

  for (let i = 1; i < lines.length; i++) {
    const clean = stripComment(lines[i]!);
    if (!clean) continue;
    const eqIdx = clean.indexOf('=');
    if (eqIdx === -1) continue;
    const key = clean.slice(0, eqIdx).trim().toLowerCase();
    const val = clean.slice(eqIdx + 1).trim() || null;

    switch (key) {
      case 'performancecurve':
        result.performanceCurve = val;
        break;
      case 'parameters':
        result.parameters = val;
        break;
      case 'panel':
        result.panel = val;
        break;
      case 'sound':
        result.sound = val;
        break;
      case 'motornoise':
        result.motorNoise = val;
        break;
      case 'ats':
        result.ats = val;
        break;
      case 'ats32':
        result.ats32 = val;
        break;
      case 'ats64':
        result.ats64 = val;
        break;
      default:
        break;
    }
  }

  return result;
}
