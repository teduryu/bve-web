import { resolveRelativePath, type VirtualFileSystem } from '../../vfs/index.ts';
import {
  createSeededRng,
  evaluateMapExpr,
  hashStringSeed,
  isEscapedQuote,
  splitMapArgs,
  type ExprEnv,
  type ExprValue,
} from './expression.ts';
import {
  getDataStartLineIndex,
  parseAiTrainFile,
  parseBveHeaderLine,
  parseBveTimeToSec,
  parseSignalListText,
  parseStationListText,
  parseStructureListText,
} from './lists.ts';
import type {
  AdhesionEvent,
  BveFileHeader,
  CabIlluminanceEvent,
  CurveEvent,
  FogEvent,
  GradientEvent,
  IrregularityEvent,
  JointNoiseEvent,
  LightColorEvent,
  LightDirectionEvent,
  LightState,
  ParsedRouteMap,
  RepeaterDefinition,
  RouteSound3DPlacement,
  RouteSoundTrigger,
  StationListEntry,
  StationStop,
  StructureListEntry,
  StructurePlacement,
  AiTrainDefinition,
  BeaconEvent,
  PreTrainPassEvent,
  SignalAspectListEntry,
  SignalObjectPlacement,
  SectionEvent,
  SpeedLimitEvent,
  TrackOffsetEvent,
} from './types.ts';

function stripComments(text: string): string {
  const lines = text.split(/\r?\n/);
  const cleaned: string[] = [];

  for (const line of lines) {
    let quote: string | null = null;
    let end = line.length;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (quote) {
        if (ch === quote && !isEscapedQuote(line, i)) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        continue;
      }
      if (ch === '#' || (ch === '/' && line[i + 1] === '/')) {
        end = i;
        break;
      }
    }
    cleaned.push(line.slice(0, end));
  }

  return cleaned.join('\n');
}

function splitStatements(body: string): string[] {
  const stmts: string[] = [];
  let current = '';
  let quote: string | null = null;

  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (quote) {
      current += ch;
      if (ch === quote && !isEscapedQuote(body, i)) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ';') {
      const trimmed = current.trim();
      if (trimmed) stmts.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }

  const tail = current.trim();
  if (tail) stmts.push(tail);
  return stmts;
}

/**
 * Evaluates a string/key/path argument supporting both BVE Map 2.02 quoted strings / `$vars`
 * and BVE Map 1.00 unquoted identifiers, filenames (e.g. `Structures_exp.txt`), and Japanese keys.
 */
function isSingleQuotedLiteral(s: string): boolean {
  if (s.length < 2) return false;
  const q = s[0];
  if (q !== "'" && q !== '"') return false;
  for (let i = 1; i < s.length - 1; i++) {
    if (s[i] === q && !isEscapedQuote(s, i)) {
      return false;
    }
  }
  return s[s.length - 1] === q;
}

function evalStringOrRaw(raw: string | undefined, env: ExprEnv): string {
  if (raw === undefined) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';

  if (isSingleQuotedLiteral(trimmed)) {
    const q = trimmed[0]!;
    const inner = trimmed.slice(1, -1);
    let unescaped = '';
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === '\\' && i + 1 < inner.length && (inner[i + 1] === q || inner[i + 1] === '\\')) {
        unescaped += inner[i + 1]!;
        i += 1;
      } else {
        unescaped += inner[i]!;
      }
    }
    return unescaped.trim();
  }

  const hasExprMarkers =
    trimmed.startsWith('$') ||
    trimmed.startsWith("'") ||
    trimmed.startsWith('"') ||
    (trimmed.includes('+') && (trimmed.includes("'") || trimmed.includes('"') || trimmed.includes('$')));
  if (hasExprMarkers) {
    return String(evaluateMapExpr(trimmed, env)).trim();
  }

  return trimmed;
}

function evalNumArg(rawArgs: string[], index: number, env: ExprEnv, fallback = 0): number {
  const raw = rawArgs[index]?.trim();
  if (!raw) return fallback;
  const val = evaluateMapExpr(raw, env);
  const n = typeof val === 'number' ? val : Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeTrackKey(raw: string): string {
  const trimmed = raw.trim().replace(/^['"]|['"]$/g, '');
  return trimmed === '' ? '0' : trimmed.toLowerCase();
}

/**
 * Pure TypeScript BVE 5 / 6 Map parser (`BveTs Map 1.00` & `BveTs Map 2.02`).
 * Resolves `include`, `Structure.Load`, `Station.Load`, `$variables`, alignment, tracks,
 * `Structure.Put` / `Put0`, and `Repeater.Begin` / `Begin0` / `End`.
 */
function splitQuotedCsv(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote && !isEscapedQuote(line, i)) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ',') {
      cells.push(current.trim());
      current = '';
    } else if (ch === '#' || ch === ';') {
      break;
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseSoundListText(
  text: string,
  listPath: string,
): { paths: Map<string, string>; refDistances: Map<string, number> } {
  const paths = new Map<string, string>();
  const refDistances = new Map<string, number>();
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let i = getDataStartLineIndex(lines); i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const parts = splitQuotedCsv(line);
    if (parts.length < 2) continue;
    const key = parts[0]!.trim().toLowerCase();
    const rel = parts[1]!.trim().replace(/^['"]|['"]$/g, '');
    if (!key || !rel) continue;
    paths.set(key, resolveRelativePath(listPath, rel));
    if (parts.length >= 3) {
      const refRaw = parts[2]!.split(';')[0]!.split('#')[0]!.trim();
      const refNum = Number(refRaw);
      if (Number.isFinite(refNum) && refNum > 0) {
        refDistances.set(key, refNum);
      }
    }
  }
  return { paths, refDistances };
}

export async function parseRouteMapFromVfs(
  vfs: VirtualFileSystem,
  entryMapPath: string,
): Promise<ParsedRouteMap> {
  const scannedFiles: string[] = [];
  const activeIncludeStack = new Set<string>();
  const warnings: string[] = [];

  const structures = new Map<string, StructureListEntry>();
  const stationsByKey = new Map<string, StationListEntry>();
  const stationStops: StationStop[] = [];
  const curves: CurveEvent[] = [];
  const gradients: GradientEvent[] = [];
  const trackOffsets: TrackOffsetEvent[] = [];
  const placements: StructurePlacement[] = [];
  const repeaters: RepeaterDefinition[] = [];
  const activeRepeaters = new Map<string, RepeaterDefinition>();
  let header: BveFileHeader | null = null;
  const fogs: FogEvent[] = [];
  const lightAmbients: LightColorEvent[] = [];
  const lightDiffuses: LightColorEvent[] = [];
  const lightDirections: LightDirectionEvent[] = [];
  const backgrounds: Array<{ distance: number; structureKey: string }> = [];
  const cabIlluminances: CabIlluminanceEvent[] = [];
  const jointNoises: JointNoiseEvent[] = [];
  const adhesions: AdhesionEvent[] = [];
  const irregularities: IrregularityEvent[] = [];
  const sounds = new Map<string, string>();
  const sounds3D = new Map<string, string>();
  const sounds3DRefDistances = new Map<string, number>();
  const soundTriggers: RouteSoundTrigger[] = [];
  const sound3DPlacements: RouteSound3DPlacement[] = [];
  const rollingNoiseChanges: Array<{ distance: number; index: number }> = [];
  const flangeNoiseChanges: Array<{ distance: number; index: number }> = [];
  const signalSpeedLimits = new Map<number, number>();
  const sections: SectionEvent[] = [];
  const beacons: BeaconEvent[] = [];
  const preTrainPasses: PreTrainPassEvent[] = [];
  const speedLimits: SpeedLimitEvent[] = [];
  const aiTrainsByKey = new Map<string, AiTrainDefinition>();
  const signalDefinitions = new Map<string, SignalAspectListEntry>();
  const signalPlacements: SignalObjectPlacement[] = [];

  const light: LightState = {
    ambient: [0.55, 0.55, 0.6],
    diffuse: [0.95, 0.95, 0.9],
    direction: [0.6, 0.4],
  };

  let gauge = 1.067;
  let lastCurveRadius = 0;
  let lastCurveCant = 0;
  let lastGradient = 0;
  let minDistance = Infinity;
  let maxDistance = -Infinity;
  let putBetweenCount = 0;
  let skippedPutBetweenCount = 0;

  const env: ExprEnv = {
    distance: 0,
    variables: new Map<string, ExprValue>(),
    rng: createSeededRng(hashStringSeed(entryMapPath.toLowerCase())),
  };

  function recordDistance(d: number): void {
    if (!Number.isFinite(d)) return;
    if (d < minDistance) minDistance = d;
    if (d > maxDistance) maxDistance = d;
  }

  const MAX_INCLUDE_DEPTH = 32;
  const MAX_INCLUDE_CALLS = 10_000;
  let totalIncludeCalls = 0;

  async function processFile(mapPath: string): Promise<void> {
    const key = mapPath.toLowerCase();
    if (activeIncludeStack.has(key)) {
      warnings.push(`Cyclic include detected and skipped: ${mapPath}`);
      return;
    }
    if (activeIncludeStack.size >= MAX_INCLUDE_DEPTH) {
      warnings.push(`Include depth limit (${MAX_INCLUDE_DEPTH}) exceeded, skipping: ${mapPath}`);
      return;
    }
    if (totalIncludeCalls >= MAX_INCLUDE_CALLS) {
      warnings.push(`Total include call limit (${MAX_INCLUDE_CALLS}) exceeded, skipping: ${mapPath}`);
      return;
    }
    totalIncludeCalls += 1;
    activeIncludeStack.add(key);
    try {
      await processFileBody(mapPath);
    } finally {
      activeIncludeStack.delete(key);
    }
  }

  async function processFileBody(mapPath: string): Promise<void> {
    if (!vfs.has(mapPath)) {
      warnings.push(`Map file not found: ${mapPath}`);
      return;
    }

    if (!scannedFiles.includes(mapPath)) scannedFiles.push(mapPath);
    const decoded = await vfs.readText(mapPath);
    const lines = decoded.text.replace(/^\uFEFF/, '').split(/\r?\n/);
    const parsedHeader = parseBveHeaderLine(lines[0] ?? '');
    if (mapPath === entryMapPath) {
      header = parsedHeader;
      if (!parsedHeader) {
        warnings.push(`Map file missing BveTs header: ${mapPath}`);
      }
    }
    const startLine = getDataStartLineIndex(lines);
    const body = stripComments(lines.slice(startLine).join('\n'));
    const statements = splitStatements(body);

    for (const stmt of statements) {
      // 1. include 'path', include path, or include $var
      const incMatch = /^include\s+(.+)$/i.exec(stmt);
      if (incMatch?.[1]) {
        const target = evalStringOrRaw(incMatch[1].trim(), env);
        if (target.includes('[[BveEx::NOMPI]]') || target.includes('[[AtsEx::NOMPI]]')) {
          continue;
        }
        const resolved = resolveRelativePath(mapPath, target);
        await processFile(resolved);
        continue;
      }

      // 2. Variable assignment: $foo = expr
      const varMatch = /^\$([^\s()+\-*/%,;'"#$=]+)\s*=\s*(.+)$/.exec(stmt);
      if (varMatch?.[1] && varMatch[2] !== undefined) {
        env.variables.set(varMatch[1].toLowerCase(), evaluateMapExpr(varMatch[2], env));
        continue;
      }

      // 3. Map element statement: Element[key?].Sub1(.Sub2)?(args)
      const callMatch =
        /^([a-zA-Z][a-zA-Z0-9]*)(?:\[([^\]]*)\])?(?:\.([a-zA-Z][a-zA-Z0-9]*))?(?:\.([a-zA-Z][a-zA-Z0-9]*))?\s*\(([\s\S]*)\)$/.exec(
          stmt,
        );
      if (callMatch?.[1]) {
        const root = callMatch[1].toLowerCase();
        const rawKey = callMatch[2] !== undefined ? evalStringOrRaw(callMatch[2], env) : '';
        const sub1 = callMatch[3]?.toLowerCase() ?? '';
        const sub2 = callMatch[4]?.toLowerCase() ?? '';
        const rawArgsStr = callMatch[5] ?? '';
        const rawArgs = rawArgsStr.trim() ? splitMapArgs(rawArgsStr) : [];

        const d = env.distance;
        recordDistance(d);

        // Structure.*
        if (root === 'structure') {
          if (sub1 === 'load') {
            const rel = evalStringOrRaw(rawArgs[0], env);
            if (rel) {
              const listPath = resolveRelativePath(mapPath, rel);
              if (vfs.has(listPath)) {
                const listText = await vfs.readText(listPath);
                const parsed = parseStructureListText(listText.text, listPath);
                for (const [k, v] of parsed) structures.set(k, v);
              } else {
                warnings.push(`Structure list not found: ${listPath}`);
              }
            }
          } else if (sub1 === 'put') {
            placements.push({
              distance: d,
              structureKey: rawKey.toLowerCase(),
              trackKey: normalizeTrackKey(evalStringOrRaw(rawArgs[0], env) || '0'),
              x: evalNumArg(rawArgs, 1, env, 0),
              y: evalNumArg(rawArgs, 2, env, 0),
              z: evalNumArg(rawArgs, 3, env, 0),
              rx: evalNumArg(rawArgs, 4, env, 0),
              ry: evalNumArg(rawArgs, 5, env, 0),
              rz: evalNumArg(rawArgs, 6, env, 0),
              tilt: evalNumArg(rawArgs, 7, env, 0),
              span: evalNumArg(rawArgs, 8, env, 0),
            });
          } else if (sub1 === 'put0') {
            placements.push({
              distance: d,
              structureKey: rawKey.toLowerCase(),
              trackKey: normalizeTrackKey(evalStringOrRaw(rawArgs[0], env) || '0'),
              x: 0,
              y: 0,
              z: 0,
              rx: 0,
              ry: 0,
              rz: 0,
              tilt: evalNumArg(rawArgs, 1, env, 0),
              span: evalNumArg(rawArgs, 2, env, 0),
            });
          } else if (sub1 === 'putbetween') {
            if (!rawKey || rawArgs.length < 2) {
              skippedPutBetweenCount += 1;
              continue;
            }
            const trackKey1 = normalizeTrackKey(evalStringOrRaw(rawArgs[0], env) || '0');
            const trackKey2 = normalizeTrackKey(evalStringOrRaw(rawArgs[1], env) || '0');
            const flag = Math.trunc(evalNumArg(rawArgs, 2, env, 0));
            placements.push({
              distance: d,
              structureKey: rawKey.toLowerCase(),
              trackKey: trackKey1,
              x: 0,
              y: 0,
              z: 0,
              rx: 0,
              ry: 0,
              rz: 0,
              tilt: flag === 1 ? 0 : 1,
              span: 0, // Auto-span sentinel: derived from loaded mesh Z-length in renderer (fallback 25m)
              putBetweenTrackKey2: trackKey2,
              putBetweenFlag: flag,
            });
            putBetweenCount += 1;
          }
          continue;
        }

        // Repeater.*
        if (root === 'repeater') {
          const repKey = rawKey.toLowerCase();
          if (sub1 === 'begin' || sub1 === 'begin0') {
            const prev = activeRepeaters.get(repKey);
            if (prev && prev.endDistance === null) {
              prev.endDistance = d;
            }

            let def: RepeaterDefinition;
            if (sub1 === 'begin0') {
              const structKeys = rawArgs
                .slice(4)
                .map((r) => evalStringOrRaw(r, env).toLowerCase())
                .filter(Boolean);
              def = {
                key: repKey,
                startDistance: d,
                endDistance: null,
                trackKey: normalizeTrackKey(evalStringOrRaw(rawArgs[0], env) || '0'),
                x: 0,
                y: 0,
                z: 0,
                rx: 0,
                ry: 0,
                rz: 0,
                tilt: evalNumArg(rawArgs, 1, env, 0),
                span: evalNumArg(rawArgs, 2, env, 5),
                interval: Math.max(0.1, evalNumArg(rawArgs, 3, env, 5)),
                structureKeys: structKeys,
              };
            } else {
              const structKeys = rawArgs
                .slice(10)
                .map((r) => evalStringOrRaw(r, env).toLowerCase())
                .filter(Boolean);
              def = {
                key: repKey,
                startDistance: d,
                endDistance: null,
                trackKey: normalizeTrackKey(evalStringOrRaw(rawArgs[0], env) || '0'),
                x: evalNumArg(rawArgs, 1, env, 0),
                y: evalNumArg(rawArgs, 2, env, 0),
                z: evalNumArg(rawArgs, 3, env, 0),
                rx: evalNumArg(rawArgs, 4, env, 0),
                ry: evalNumArg(rawArgs, 5, env, 0),
                rz: evalNumArg(rawArgs, 6, env, 0),
                tilt: evalNumArg(rawArgs, 7, env, 0),
                span: evalNumArg(rawArgs, 8, env, 5),
                interval: Math.max(0.1, evalNumArg(rawArgs, 9, env, 5)),
                structureKeys: structKeys,
              };
            }
            repeaters.push(def);
            activeRepeaters.set(repKey, def);
          } else if (sub1 === 'end') {
            const active = activeRepeaters.get(repKey);
            if (active) {
              active.endDistance = d;
              activeRepeaters.delete(repKey);
            }
          }
          continue;
        }

        // Curve.*
        if (root === 'curve') {
          if (sub1 === 'setgauge' || sub1 === 'gauge') {
            const g = evalNumArg(rawArgs, 0, env, 1.067);
            if (g > 0.2) gauge = g;
          } else if (sub1 === 'begintransition') {
            curves.push({ distance: d, kind: 'begin_transition', radius: 0, cant: 0 });
          } else if (sub1 === 'begin') {
            const radius = evalNumArg(rawArgs, 0, env, 0);
            const cant = evalNumArg(rawArgs, 1, env, 0);
            lastCurveRadius = radius;
            lastCurveCant = cant;
            curves.push({ distance: d, kind: 'begin', radius, cant });
          } else if (sub1 === 'end') {
            lastCurveRadius = 0;
            lastCurveCant = 0;
            curves.push({ distance: d, kind: 'end', radius: 0, cant: 0 });
          } else if (sub1 === 'interpolate') {
            const radius = evalNumArg(rawArgs, 0, env, lastCurveRadius);
            const cant = evalNumArg(rawArgs, 1, env, lastCurveCant);
            lastCurveRadius = radius;
            lastCurveCant = cant;
            curves.push({ distance: d, kind: 'interpolate', radius, cant });
          } else if (sub1 === 'change') {
            const radius = evalNumArg(rawArgs, 0, env, lastCurveRadius);
            const cant = evalNumArg(rawArgs, 1, env, lastCurveCant);
            lastCurveRadius = radius;
            lastCurveCant = cant;
            curves.push({ distance: d, kind: 'change', radius, cant });
          }
          continue;
        }

        // Gradient.*
        if (root === 'gradient') {
          if (sub1 === 'begintransition') {
            gradients.push({ distance: d, kind: 'begin_transition', gradient: lastGradient });
          } else if (sub1 === 'begin') {
            const gradient = evalNumArg(rawArgs, 0, env, 0);
            lastGradient = gradient;
            gradients.push({ distance: d, kind: 'begin', gradient });
          } else if (sub1 === 'end') {
            lastGradient = 0;
            gradients.push({ distance: d, kind: 'end', gradient: 0 });
          } else if (sub1 === 'interpolate') {
            const gradient = evalNumArg(rawArgs, 0, env, lastGradient);
            lastGradient = gradient;
            gradients.push({ distance: d, kind: 'interpolate', gradient });
          }
          continue;
        }

        // Legacy.* (BVE5 compatibility: Legacy.Curve, Legacy.Pitch, Legacy.Fog)
        if (root === 'legacy') {
          if (sub1 === 'curve') {
            const radius = evalNumArg(rawArgs, 0, env, 0);
            const cant = evalNumArg(rawArgs, 1, env, 0);
            lastCurveRadius = radius;
            lastCurveCant = cant;
            curves.push({
              distance: d,
              kind: 'legacy',
              radius,
              cant,
            });
          } else if (sub1 === 'pitch') {
            const gradient = evalNumArg(rawArgs, 0, env, 0);
            lastGradient = gradient;
            gradients.push({
              distance: d,
              kind: 'legacy',
              gradient,
            });
          } else if (sub1 === 'fog') {
            const start = evalNumArg(rawArgs, 0, env, 0);
            const end = evalNumArg(rawArgs, 1, env, 600);
            const density = end > start ? Math.min(0.02, 2.0 / (end - start)) : 0;
            fogs.push({
              distance: d,
              kind: 'linear',
              density,
              start,
              end,
              r: evalNumArg(rawArgs, 2, env, 200) / 255,
              g: evalNumArg(rawArgs, 3, env, 215) / 255,
              b: evalNumArg(rawArgs, 4, env, 235) / 255,
            });
          }
          continue;
        }

        // Track[key].*
        if (root === 'track') {
          const trackKey = normalizeTrackKey(rawKey);
          if (sub1 === 'position') {
            const radius = rawArgs.length > 2 ? evalNumArg(rawArgs, 2, env, 0) : 0;
            const radiusY = rawArgs.length > 3 ? evalNumArg(rawArgs, 3, env, 0) : 0;
            trackOffsets.push({
              distance: d,
              trackKey,
              axis: 'position',
              x: evalNumArg(rawArgs, 0, env, 0),
              y: evalNumArg(rawArgs, 1, env, 0),
              radius: radius !== 0 ? radius : undefined,
              radiusY: radiusY !== 0 ? radiusY : undefined,
            });
          } else if (sub1 === 'x' && sub2 === 'interpolate') {
            const radius = rawArgs.length > 1 ? evalNumArg(rawArgs, 1, env, 0) : 0;
            trackOffsets.push({
              distance: d,
              trackKey,
              axis: 'x',
              x: evalNumArg(rawArgs, 0, env, 0),
              radius: radius !== 0 ? radius : undefined,
            });
          } else if (sub1 === 'y' && sub2 === 'interpolate') {
            const radius = rawArgs.length > 1 ? evalNumArg(rawArgs, 1, env, 0) : 0;
            trackOffsets.push({
              distance: d,
              trackKey,
              axis: 'y',
              y: evalNumArg(rawArgs, 0, env, 0),
              radius: radius !== 0 ? radius : undefined,
            });
          } else if (sub1 === 'cant' && sub2 === 'interpolate') {
            trackOffsets.push({
              distance: d,
              trackKey,
              axis: 'cant',
              cant: evalNumArg(rawArgs, 0, env, 0),
            });
          }
          continue;
        }

        // Station.*
        if (root === 'station') {
          if (sub1 === 'load') {
            const rel = evalStringOrRaw(rawArgs[0], env);
            if (rel) {
              const listPath = resolveRelativePath(mapPath, rel);
              if (vfs.has(listPath)) {
                const listText = await vfs.readText(listPath);
                const parsed = parseStationListText(listText.text);
                for (const [k, v] of parsed) stationsByKey.set(k, v);
              } else {
                warnings.push(`Station list not found: ${listPath}`);
              }
            }
          } else if (sub1 === 'put') {
            const stKey = rawKey.toLowerCase();
            const entry = stationsByKey.get(stKey);
            stationStops.push({
              distance: d,
              stationKey: stKey,
              name: entry?.name || rawKey || `Station @ ${d}m`,
              doorSide: Math.trunc(evalNumArg(rawArgs, 0, env, -1)),
              marginMin: evalNumArg(rawArgs, 1, env, -4),
              marginMax: evalNumArg(rawArgs, 2, env, 4),
              isPass: entry?.isPass ?? false,
              arrivalTimeSec: entry?.arrivalTimeSec ?? null,
              departureTimeSec: entry?.departureTimeSec ?? null,
              stoppageTimeSec: entry?.stoppageTimeSec ?? 20,
              defaultTimeSec: entry?.defaultTimeSec ?? null,
              signalFlag: entry?.signalFlag ?? 0,
              alightingTimeSec: entry?.alightingTimeSec ?? 0,
              passengers: entry?.passengers ?? 0,
              arrivalSoundKey: entry?.arrivalSoundKey ?? null,
              departureSoundKey: entry?.departureSoundKey ?? null,
              doorReopenProb: entry?.doorReopenProb ?? 0,
              stuckInDoorProb: entry?.stuckInDoorProb ?? 0,
            });
          }
          continue;
        }

        // Light / Fog / Background / CabIlluminance / JointNoise / Adhesion / Irregularity
        if (root === 'light') {
          if (sub1 === 'ambient') {
            const r = evalNumArg(rawArgs, 0, env, 0.55);
            const g = evalNumArg(rawArgs, 1, env, 0.55);
            const b = evalNumArg(rawArgs, 2, env, 0.6);
            if (lightAmbients.length === 0) light.ambient = [r, g, b];
            lightAmbients.push({ distance: d, r, g, b });
          } else if (sub1 === 'diffuse') {
            const r = evalNumArg(rawArgs, 0, env, 0.95);
            const g = evalNumArg(rawArgs, 1, env, 0.95);
            const b = evalNumArg(rawArgs, 2, env, 0.9);
            if (lightDiffuses.length === 0) light.diffuse = [r, g, b];
            lightDiffuses.push({ distance: d, r, g, b });
          } else if (sub1 === 'direction') {
            const pitch = evalNumArg(rawArgs, 0, env, 0.5236);
            const yaw = evalNumArg(rawArgs, 1, env, 0.7854);
            if (lightDirections.length === 0) light.direction = [pitch, yaw];
            lightDirections.push({ distance: d, pitch, yaw });
          }
          continue;
        }

        if (root === 'fog' && sub1 === 'interpolate') {
          fogs.push({
            distance: d,
            kind: 'exp',
            density: rawArgs.length > 0 ? evalNumArg(rawArgs, 0, env, 0.0005) : Number.NaN,
            r: rawArgs.length > 1 ? evalNumArg(rawArgs, 1, env, 0.78) : Number.NaN,
            g: rawArgs.length > 2 ? evalNumArg(rawArgs, 2, env, 0.85) : Number.NaN,
            b: rawArgs.length > 3 ? evalNumArg(rawArgs, 3, env, 0.92) : Number.NaN,
          });
          continue;
        }

        if (root === 'background' && sub1 === 'change') {
          const bgKey = evalStringOrRaw(rawArgs[0], env).toLowerCase();
          if (bgKey) backgrounds.push({ distance: d, structureKey: bgKey });
          continue;
        }

        if (root === 'cabilluminance') {
          if (sub1 === 'set') {
            cabIlluminances.push({
              distance: d,
              value: evalNumArg(rawArgs, 0, env, 1),
              interpolate: false,
            });
          } else if (sub1 === 'interpolate') {
            cabIlluminances.push({
              distance: d,
              value: rawArgs.length > 0 ? evalNumArg(rawArgs, 0, env, Number.NaN) : Number.NaN,
              interpolate: true,
            });
          }
          continue;
        }

        if (root === 'jointnoise' && sub1 === 'play') {
          jointNoises.push({
            distance: d,
            index: Math.trunc(evalNumArg(rawArgs, 0, env, 0)),
          });
          continue;
        }

        if (root === 'adhesion' && sub1 === 'change') {
          adhesions.push({
            distance: d,
            a: evalNumArg(rawArgs, 0, env, 0.25),
            b: evalNumArg(rawArgs, 1, env, 0),
            c: evalNumArg(rawArgs, 2, env, 0),
          });
          continue;
        }

        if (root === 'irregularity' && sub1 === 'change') {
          irregularities.push({
            distance: d,
            x: evalNumArg(rawArgs, 0, env, 0),
            y: evalNumArg(rawArgs, 1, env, 0),
            r: evalNumArg(rawArgs, 2, env, 0),
            lx: evalNumArg(rawArgs, 3, env, 50),
            ly: evalNumArg(rawArgs, 4, env, 50),
            lr: evalNumArg(rawArgs, 5, env, 50),
          });
          continue;
        }

        if (root === 'sound') {
          if (sub1 === 'load') {
            const rel = evalStringOrRaw(rawArgs[0], env);
            if (rel) {
              const listPath = resolveRelativePath(mapPath, rel);
              if (vfs.has(listPath)) {
                const listText = await vfs.readText(listPath);
                const parsed = parseSoundListText(listText.text, listPath);
                for (const [k, v] of parsed.paths) sounds.set(k, v);
              } else {
                warnings.push(`Sound list not found: ${listPath}`);
              }
            }
          } else if (sub1 === 'play' && rawKey) {
            soundTriggers.push({ distance: d, soundKey: rawKey.toLowerCase() });
          }
          continue;
        }

        if (root === 'sound3d') {
          if (sub1 === 'load') {
            const rel = evalStringOrRaw(rawArgs[0], env);
            if (rel) {
              const listPath = resolveRelativePath(mapPath, rel);
              if (vfs.has(listPath)) {
                const listText = await vfs.readText(listPath);
                const parsed = parseSoundListText(listText.text, listPath);
                for (const [k, v] of parsed.paths) sounds3D.set(k, v);
                for (const [k, r] of parsed.refDistances) sounds3DRefDistances.set(k, r);
              } else {
                warnings.push(`Sound3D list not found: ${listPath}`);
              }
            }
          } else if (sub1 === 'put' && rawKey) {
            sound3DPlacements.push({
              distance: d,
              soundKey: rawKey.toLowerCase(),
              x: evalNumArg(rawArgs, 0, env, 0),
              y: evalNumArg(rawArgs, 1, env, 0),
            });
          }
          continue;
        }

        if (root === 'rollingnoise' && sub1 === 'change') {
          rollingNoiseChanges.push({
            distance: d,
            index: Math.trunc(evalNumArg(rawArgs, 0, env, 0)),
          });
          continue;
        }

        if (root === 'flangenoise' && sub1 === 'change') {
          flangeNoiseChanges.push({
            distance: d,
            index: Math.trunc(evalNumArg(rawArgs, 0, env, 0)),
          });
          continue;
        }

        // Signal.SpeedLimit(v0, v1, ...) / Signal.Load(file) / Signal[key].Put(...)
        if (root === 'signal') {
          if (sub1 === 'speedlimit') {
            for (let i = 0; i < rawArgs.length; i++) {
              const raw = rawArgs[i]?.trim() ?? '';
              if (!raw) continue;
              const val = evaluateMapExpr(raw, env);
              if (typeof val === 'number' && Number.isFinite(val)) {
                signalSpeedLimits.set(i, val);
              }
            }
          } else if (sub1 === 'load') {
            const rel = evalStringOrRaw(rawArgs[0], env);
            if (rel) {
              const listPath = resolveRelativePath(mapPath, rel);
              if (vfs.has(listPath)) {
                const listText = await vfs.readText(listPath);
                const parsed = parseSignalListText(listText.text);
                for (const [k, v] of parsed) signalDefinitions.set(k, v);
              } else {
                warnings.push(`Signal list not found: ${listPath}`);
              }
            }
          } else if (sub1 === 'put' && rawKey) {
            signalPlacements.push({
              distance: d,
              signalKey: rawKey.toLowerCase(),
              sectionOffset: Math.trunc(evalNumArg(rawArgs, 0, env, 0)),
              trackKey: normalizeTrackKey(evalStringOrRaw(rawArgs[1], env) || '0'),
              x: evalNumArg(rawArgs, 2, env, 0),
              y: evalNumArg(rawArgs, 3, env, 0),
              z: evalNumArg(rawArgs, 4, env, 0),
              rx: evalNumArg(rawArgs, 5, env, 0),
              ry: evalNumArg(rawArgs, 6, env, 0),
              rz: evalNumArg(rawArgs, 7, env, 0),
              tilt: evalNumArg(rawArgs, 8, env, 0),
              span: evalNumArg(rawArgs, 9, env, 0),
            });
          }
          continue;
        }

        // Train.Add(key, file, trackKey?, dir?) / Train[key].Load / SetTrack / Enable / Stop
        if (root === 'train') {
          const ensureTrain = (keyRaw: string): AiTrainDefinition => {
            const lk = keyRaw.toLowerCase();
            let def = aiTrainsByKey.get(lk);
            if (!def) {
              def = {
                key: lk,
                filePath: '',
                trackKey: '1',
                direction: -1,
                enableTimeSec: null,
                cars: [],
                stops: [],
              };
              aiTrainsByKey.set(lk, def);
            }
            return def;
          };

          if (sub1 === 'add') {
            const tKey = evalStringOrRaw(rawArgs[0], env);
            const relFile = evalStringOrRaw(rawArgs[1], env);
            if (tKey && relFile) {
              const def = ensureTrain(tKey);
              const resolved = resolveRelativePath(mapPath, relFile);
              def.filePath = resolved;
              if (rawArgs[2]) def.trackKey = normalizeTrackKey(evalStringOrRaw(rawArgs[2], env) || '1');
              if (rawArgs[3]) def.direction = evalNumArg(rawArgs, 3, env, -1) >= 0 ? 1 : -1;
              if (vfs.has(resolved)) {
                const txt = await vfs.readText(resolved);
                const parsedTrain = parseAiTrainFile(txt.text);
                def.cars = parsedTrain.cars;
                def.sounds3D = parsedTrain.sounds3D;
              }
            }
          } else if (sub1 === 'load' && rawKey) {
            const relFile = evalStringOrRaw(rawArgs[0], env);
            if (relFile) {
              const def = ensureTrain(rawKey);
              const resolved = resolveRelativePath(mapPath, relFile);
              def.filePath = resolved;
              if (rawArgs[1]) def.trackKey = normalizeTrackKey(evalStringOrRaw(rawArgs[1], env) || '1');
              if (rawArgs[2]) def.direction = evalNumArg(rawArgs, 2, env, -1) >= 0 ? 1 : -1;
              if (vfs.has(resolved)) {
                const txt = await vfs.readText(resolved);
                const parsedTrain = parseAiTrainFile(txt.text);
                def.cars = parsedTrain.cars;
                def.sounds3D = parsedTrain.sounds3D;
              }
            }
          } else if (sub1 === 'settrack' && rawKey) {
            const def = ensureTrain(rawKey);
            def.trackKey = normalizeTrackKey(evalStringOrRaw(rawArgs[0], env) || '1');
            def.direction = evalNumArg(rawArgs, 1, env, -1) >= 0 ? 1 : -1;
          } else if (sub1 === 'enable' && rawKey) {
            const def = ensureTrain(rawKey);
            const raw = rawArgs[0]?.trim() ?? '';
            const tSec = parseBveTimeToSec(raw);
            if (tSec !== null) {
              def.enableTimeSec = tSec;
            } else {
              const val = evaluateMapExpr(raw, env);
              if (typeof val === 'number' && Number.isFinite(val)) {
                def.enableTimeSec = val;
              }
            }
          } else if (sub1 === 'stop' && rawKey) {
            const def = ensureTrain(rawKey);
            def.stops.push({
              distance: d,
              decelKmhPerSec: Math.max(0.2, evalNumArg(rawArgs, 0, env, 2.5)),
              stopDurationSec: Math.max(0, evalNumArg(rawArgs, 1, env, 0)),
              accelKmhPerSec: Math.max(0.2, evalNumArg(rawArgs, 2, env, 3.0)),
              maxSpeedKmh: Math.max(5, evalNumArg(rawArgs, 3, env, 50)),
            });
          }
          continue;
        }

        // Section.BeginNew(s0, s1, ...) / Section.Begin(s0, s1, ...)
        if (root === 'section' && (sub1 === 'beginnew' || sub1 === 'begin')) {
          const aspects: number[] = [];
          for (let i = 0; i < rawArgs.length; i++) {
            const raw = rawArgs[i]?.trim() ?? '';
            if (!raw) continue;
            const val = evaluateMapExpr(raw, env);
            if (typeof val === 'number' && Number.isFinite(val)) {
              aspects.push(Math.trunc(val));
            }
          }
          if (aspects.length > 0) {
            sections.push({ distance: d, aspects });
          }
          continue;
        }

        // Beacon.Put(type, sectionIndex, sendData)
        if (root === 'beacon' && sub1 === 'put') {
          beacons.push({
            distance: d,
            type: Math.trunc(evalNumArg(rawArgs, 0, env, 0)),
            sectionIndex: Math.trunc(evalNumArg(rawArgs, 1, env, 0)),
            optional: Math.trunc(evalNumArg(rawArgs, 2, env, 0)),
          });
          continue;
        }

        // PreTrain.Pass(HH:MM:SS) or PreTrain.Pass(seconds)
        if (root === 'pretrain' && sub1 === 'pass') {
          const raw = rawArgs[0]?.trim() ?? '';
          const timeFromClock = parseBveTimeToSec(raw);
          if (timeFromClock !== null) {
            preTrainPasses.push({ distance: d, timeSec: timeFromClock });
          } else {
            const val = evaluateMapExpr(raw, env);
            if (typeof val === 'number' && Number.isFinite(val)) {
              preTrainPasses.push({ distance: d, timeSec: val });
            }
          }
          continue;
        }

        // SpeedLimit.Begin(kmh) / SpeedLimit.End()
        if (root === 'speedlimit') {
          if (sub1 === 'begin') {
            speedLimits.push({
              distance: d,
              limitKmh: evalNumArg(rawArgs, 0, env, 80),
            });
          } else if (sub1 === 'end') {
            speedLimits.push({ distance: d, limitKmh: null });
          }
          continue;
        }

        continue;
      }

      // 4. Otherwise treat as a distance marker expression (e.g. `100;` or `250 + 50;`)
      const distVal = evaluateMapExpr(stmt, env);
      if (typeof distVal === 'number' && Number.isFinite(distVal)) {
        env.distance = distVal;
        recordDistance(distVal);
      }
    }
  }

  await processFile(entryMapPath);

  if (!Number.isFinite(minDistance)) minDistance = 0;
  if (!Number.isFinite(maxDistance)) maxDistance = 0;

  for (const rep of repeaters) {
    if (rep.endDistance === null) {
      rep.endDistance = maxDistance;
    }
  }

  curves.sort((a, b) => a.distance - b.distance);
  gradients.sort((a, b) => a.distance - b.distance);
  trackOffsets.sort((a, b) => a.distance - b.distance);
  stationStops.sort((a, b) => a.distance - b.distance);
  fogs.sort((a, b) => a.distance - b.distance);
  // Resolve omitted Fog.Interpolate parameters in distance order
  let lastFog = { density: 0.0005, r: 0.78, g: 0.85, b: 0.92 };
  for (const f of fogs) {
    if (!Number.isFinite(f.density)) f.density = lastFog.density;
    if (!Number.isFinite(f.r)) f.r = lastFog.r;
    if (!Number.isFinite(f.g)) f.g = lastFog.g;
    if (!Number.isFinite(f.b)) f.b = lastFog.b;
    lastFog = { density: f.density, r: f.r, g: f.g, b: f.b };
  }
  lightAmbients.sort((a, b) => a.distance - b.distance);
  lightDiffuses.sort((a, b) => a.distance - b.distance);
  lightDirections.sort((a, b) => a.distance - b.distance);
  backgrounds.sort((a, b) => a.distance - b.distance);
  cabIlluminances.sort((a, b) => a.distance - b.distance);
  // Resolve omitted CabIlluminance.Interpolate values in distance order
  let lastCabIllum = 1;
  for (const c of cabIlluminances) {
    if (!Number.isFinite(c.value)) c.value = lastCabIllum;
    lastCabIllum = c.value;
  }
  jointNoises.sort((a, b) => a.distance - b.distance);
  adhesions.sort((a, b) => a.distance - b.distance);
  irregularities.sort((a, b) => a.distance - b.distance);
  soundTriggers.sort((a, b) => a.distance - b.distance);
  sound3DPlacements.sort((a, b) => a.distance - b.distance);
  rollingNoiseChanges.sort((a, b) => a.distance - b.distance);
  flangeNoiseChanges.sort((a, b) => a.distance - b.distance);
  sections.sort((a, b) => a.distance - b.distance);
  beacons.sort((a, b) => a.distance - b.distance);
  preTrainPasses.sort((a, b) => a.distance - b.distance);
  speedLimits.sort((a, b) => a.distance - b.distance);
  signalPlacements.sort((a, b) => a.distance - b.distance);
  const aiTrains = Array.from(aiTrainsByKey.values());
  for (const tr of aiTrains) {
    tr.stops.sort((a, b) => (tr.direction > 0 ? a.distance - b.distance : b.distance - a.distance));
  }

  return {
    entryPath: entryMapPath,
    header,
    scannedFiles,
    minDistance,
    maxDistance,
    gauge,
    structures,
    stationsByKey,
    stationStops,
    curves,
    gradients,
    trackOffsets,
    placements,
    repeaters,
    fogs,
    light,
    lightAmbients,
    lightDiffuses,
    lightDirections,
    backgrounds,
    cabIlluminances,
    jointNoises,
    adhesions,
    irregularities,
    sounds,
    sounds3D,
    sounds3DRefDistances,
    soundTriggers,
    sound3DPlacements,
    rollingNoiseChanges,
    flangeNoiseChanges,
    signalSpeedLimits,
    sections,
    beacons,
    preTrainPasses,
    speedLimits,
    aiTrains,
    signalDefinitions,
    signalPlacements,
    putBetweenCount,
    skippedPutBetweenCount,
    warnings,
  };
}
