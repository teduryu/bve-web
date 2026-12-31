import { resolveRelativePath, type VirtualFileSystem } from '../../vfs/index.ts';
import { evaluateMapExpr, splitMapArgs, type ExprEnv, type ExprValue } from './expression.ts';
import { parseStationListText, parseStructureListText } from './lists.ts';
import type {
  CurveEvent,
  FogEvent,
  GradientEvent,
  LightState,
  ParsedRouteMap,
  RepeaterDefinition,
  StationListEntry,
  StationStop,
  StructureListEntry,
  StructurePlacement,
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
        if (ch === quote && line[i - 1] !== '\\') quote = null;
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
      if (ch === quote && body[i - 1] !== '\\') quote = null;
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

function numArg(args: ExprValue[], index: number, fallback = 0): number {
  const v = args[index];
  if (v === undefined || v === '') return fallback;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function strArg(args: ExprValue[], index: number, fallback = ''): string {
  const v = args[index];
  if (v === undefined) return fallback;
  return String(v).trim();
}

function normalizeTrackKey(raw: string): string {
  const trimmed = raw.trim().replace(/^['"]|['"]$/g, '');
  return trimmed === '' ? '0' : trimmed.toLowerCase();
}

/**
 * Pure TypeScript BVE 5 / 6 Map parser (`BveTs Map 2.02` + BVE5 legacy syntax).
 * Resolves `include`, `Structure.Load`, `Station.Load`, `$variables`, alignment, tracks,
 * `Structure.Put` / `Put0`, and `Repeater.Begin` / `Begin0` / `End`.
 */
export async function parseRouteMapFromVfs(
  vfs: VirtualFileSystem,
  entryMapPath: string,
): Promise<ParsedRouteMap> {
  const scannedFiles: string[] = [];
  const visited = new Set<string>();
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
  const fogs: FogEvent[] = [];
  const backgrounds: Array<{ distance: number; structureKey: string }> = [];

  const light: LightState = {
    ambient: [0.55, 0.55, 0.6],
    diffuse: [0.95, 0.95, 0.9],
    direction: [0.6, 0.4],
  };

  let gauge = 1.067;
  let minDistance = Infinity;
  let maxDistance = -Infinity;
  let skippedPutBetweenCount = 0;

  const env: ExprEnv = {
    distance: 0,
    variables: new Map<string, ExprValue>(),
  };

  function recordDistance(d: number): void {
    if (!Number.isFinite(d)) return;
    if (d < minDistance) minDistance = d;
    if (d > maxDistance) maxDistance = d;
  }

  async function processFile(mapPath: string): Promise<void> {
    const key = mapPath.toLowerCase();
    if (visited.has(key)) return;
    visited.add(key);

    if (!vfs.has(mapPath)) {
      warnings.push(`Map file not found: ${mapPath}`);
      return;
    }

    scannedFiles.push(mapPath);
    const decoded = await vfs.readText(mapPath);
    const lines = decoded.text.replace(/^\uFEFF/, '').split(/\r?\n/);
    const body = stripComments(lines.slice(1).join('\n'));
    const statements = splitStatements(body);

    for (const stmt of statements) {
      // 1. include 'path'
      const incMatch = /^include\s+['"]([^'"]+)['"]$/i.exec(stmt);
      if (incMatch?.[1]) {
        const target = incMatch[1];
        if (target.includes('[[BveEx::NOMPI]]') || target.includes('[[AtsEx::NOMPI]]')) {
          continue;
        }
        const resolved = resolveRelativePath(mapPath, target);
        await processFile(resolved);
        continue;
      }

      // 2. Variable assignment: $foo = expr
      const varMatch = /^\$([a-zA-Z0-9_]+)\s*=\s*(.+)$/.exec(stmt);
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
        const rawKey = callMatch[2] !== undefined ? String(evaluateMapExpr(callMatch[2], env)) : '';
        const sub1 = callMatch[3]?.toLowerCase() ?? '';
        const sub2 = callMatch[4]?.toLowerCase() ?? '';
        const rawArgs = callMatch[5] ?? '';
        const argParts = rawArgs.trim() ? splitMapArgs(rawArgs) : [];
        const args = argParts.map((a) => (a === '' ? '' : evaluateMapExpr(a, env)));

        const d = env.distance;
        recordDistance(d);

        // Structure.*
        if (root === 'structure') {
          if (sub1 === 'load') {
            const rel = strArg(args, 0);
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
              trackKey: normalizeTrackKey(strArg(args, 0, '0')),
              x: numArg(args, 1, 0),
              y: numArg(args, 2, 0),
              z: numArg(args, 3, 0),
              rx: numArg(args, 4, 0),
              ry: numArg(args, 5, 0),
              rz: numArg(args, 6, 0),
              tilt: numArg(args, 7, 0),
              span: numArg(args, 8, 0),
            });
          } else if (sub1 === 'put0') {
            placements.push({
              distance: d,
              structureKey: rawKey.toLowerCase(),
              trackKey: normalizeTrackKey(strArg(args, 0, '0')),
              x: 0,
              y: 0,
              z: 0,
              rx: 0,
              ry: 0,
              rz: 0,
              tilt: numArg(args, 1, 0),
              span: numArg(args, 2, 0),
            });
          } else if (sub1 === 'putbetween') {
            skippedPutBetweenCount += 1;
          }
          continue;
        }

        // Repeater.*
        if (root === 'repeater') {
          const repKey = rawKey.toLowerCase();
          if (sub1 === 'begin' || sub1 === 'begin0') {
            // Close any previously open repeater with the same key
            const prev = activeRepeaters.get(repKey);
            if (prev && prev.endDistance === null) {
              prev.endDistance = d;
            }

            let def: RepeaterDefinition;
            if (sub1 === 'begin0') {
              const structKeys = args
                .slice(4)
                .map((v) => String(v).trim().toLowerCase())
                .filter(Boolean);
              def = {
                key: repKey,
                startDistance: d,
                endDistance: null,
                trackKey: normalizeTrackKey(strArg(args, 0, '0')),
                x: 0,
                y: 0,
                z: 0,
                rx: 0,
                ry: 0,
                rz: 0,
                tilt: numArg(args, 1, 0),
                span: numArg(args, 2, 5),
                interval: Math.max(0.5, numArg(args, 3, 5)),
                structureKeys: structKeys,
              };
            } else {
              const structKeys = args
                .slice(10)
                .map((v) => String(v).trim().toLowerCase())
                .filter(Boolean);
              def = {
                key: repKey,
                startDistance: d,
                endDistance: null,
                trackKey: normalizeTrackKey(strArg(args, 0, '0')),
                x: numArg(args, 1, 0),
                y: numArg(args, 2, 0),
                z: numArg(args, 3, 0),
                rx: numArg(args, 4, 0),
                ry: numArg(args, 5, 0),
                rz: numArg(args, 6, 0),
                tilt: numArg(args, 7, 0),
                span: numArg(args, 8, 5),
                interval: Math.max(0.5, numArg(args, 9, 5)),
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
            const g = numArg(args, 0, 1.067);
            if (g > 0.2) gauge = g;
          } else if (sub1 === 'begintransition') {
            curves.push({ distance: d, kind: 'begin_transition', radius: 0, cant: 0 });
          } else if (sub1 === 'begin') {
            curves.push({
              distance: d,
              kind: 'begin',
              radius: numArg(args, 0, 0),
              cant: numArg(args, 1, 0),
            });
          } else if (sub1 === 'end') {
            curves.push({ distance: d, kind: 'end', radius: 0, cant: 0 });
          } else if (sub1 === 'interpolate') {
            curves.push({
              distance: d,
              kind: 'interpolate',
              radius: numArg(args, 0, 0),
              cant: numArg(args, 1, 0),
            });
          } else if (sub1 === 'change') {
            curves.push({
              distance: d,
              kind: 'change',
              radius: numArg(args, 0, 0),
              cant: numArg(args, 1, 0),
            });
          }
          continue;
        }

        // Gradient.*
        if (root === 'gradient') {
          if (sub1 === 'begintransition') {
            gradients.push({ distance: d, kind: 'begin_transition', gradient: 0 });
          } else if (sub1 === 'begin') {
            gradients.push({ distance: d, kind: 'begin', gradient: numArg(args, 0, 0) });
          } else if (sub1 === 'end') {
            gradients.push({ distance: d, kind: 'end', gradient: 0 });
          } else if (sub1 === 'interpolate') {
            gradients.push({ distance: d, kind: 'interpolate', gradient: numArg(args, 0, 0) });
          }
          continue;
        }

        // Legacy.* (BVE5 compatibility: Legacy.Curve, Legacy.Pitch, Legacy.Fog)
        if (root === 'legacy') {
          if (sub1 === 'curve') {
            curves.push({
              distance: d,
              kind: 'legacy',
              radius: numArg(args, 0, 0),
              cant: numArg(args, 1, 0),
            });
          } else if (sub1 === 'pitch') {
            gradients.push({
              distance: d,
              kind: 'legacy',
              gradient: numArg(args, 0, 0),
            });
          } else if (sub1 === 'fog') {
            const start = numArg(args, 0, 0);
            const end = numArg(args, 1, 600);
            const density = end > start ? Math.min(0.02, 2.0 / (end - start)) : 0;
            fogs.push({
              distance: d,
              density,
              r: numArg(args, 2, 200) / 255,
              g: numArg(args, 3, 215) / 255,
              b: numArg(args, 4, 235) / 255,
            });
          }
          continue;
        }

        // Track[key].*
        if (root === 'track') {
          const trackKey = normalizeTrackKey(rawKey);
          if (sub1 === 'position') {
            trackOffsets.push({
              distance: d,
              trackKey,
              axis: 'position',
              x: numArg(args, 0, 0),
              y: numArg(args, 1, 0),
            });
          } else if (sub1 === 'x' && sub2 === 'interpolate') {
            trackOffsets.push({ distance: d, trackKey, axis: 'x', x: numArg(args, 0, 0) });
          } else if (sub1 === 'y' && sub2 === 'interpolate') {
            trackOffsets.push({ distance: d, trackKey, axis: 'y', y: numArg(args, 0, 0) });
          } else if (sub1 === 'cant' && sub2 === 'interpolate') {
            trackOffsets.push({ distance: d, trackKey, axis: 'cant', cant: numArg(args, 0, 0) });
          }
          continue;
        }

        // Station.*
        if (root === 'station') {
          if (sub1 === 'load') {
            const rel = strArg(args, 0);
            if (rel) {
              const listPath = resolveRelativePath(mapPath, rel);
              if (vfs.has(listPath)) {
                const listText = await vfs.readText(listPath);
                const parsed = parseStationListText(listText.text);
                for (const [k, v] of parsed) stationsByKey.set(k, v);
              }
            }
          } else if (sub1 === 'put') {
            const stKey = rawKey.toLowerCase();
            const entry = stationsByKey.get(stKey);
            stationStops.push({
              distance: d,
              stationKey: stKey,
              name: entry?.name || rawKey || `Station @ ${d}m`,
            });
          }
          continue;
        }

        // Light / Fog / Background
        if (root === 'light') {
          if (sub1 === 'ambient') {
            light.ambient = [numArg(args, 0, 0.55), numArg(args, 1, 0.55), numArg(args, 2, 0.6)];
          } else if (sub1 === 'diffuse') {
            light.diffuse = [numArg(args, 0, 0.95), numArg(args, 1, 0.95), numArg(args, 2, 0.9)];
          } else if (sub1 === 'direction') {
            light.direction = [numArg(args, 0, 0.6), numArg(args, 1, 0.4)];
          }
          continue;
        }

        if (root === 'fog' && sub1 === 'interpolate') {
          fogs.push({
            distance: d,
            density: numArg(args, 0, 0.0005),
            r: numArg(args, 1, 0.78),
            g: numArg(args, 2, 0.85),
            b: numArg(args, 3, 0.92),
          });
          continue;
        }

        if (root === 'background' && sub1 === 'change') {
          const bgKey = strArg(args, 0).toLowerCase();
          if (bgKey) backgrounds.push({ distance: d, structureKey: bgKey });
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

  // Close any open repeaters at maxDistance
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
  backgrounds.sort((a, b) => a.distance - b.distance);

  return {
    entryPath: entryMapPath,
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
    backgrounds,
    skippedPutBetweenCount,
    warnings,
  };
}
