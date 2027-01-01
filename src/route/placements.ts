import type { ParsedRouteMap, StructurePlacement } from '../parsers/map/index.ts';

export interface ExpandedRoutePlacements {
  /** All placements (explicit Put/Put0 + expanded Repeaters) sorted by distance ascending */
  items: StructurePlacement[];
  explicitCount: number;
  repeaterInstanceCount: number;
  unresolvedKeyCount: number;
  /** Number of repeaters that hit `MAX_INSTANCES_PER_REPEATER` */
  truncatedRepeaterCount: number;
  warnings: string[];
}

const MAX_INSTANCES_PER_REPEATER = 50000;

/**
 * Expands all `Repeater` definitions into concrete `StructurePlacement` records,
 * merges them with explicit `Structure.Put` / `Put0` placements, and sorts by distance.
 */
export function expandRoutePlacements(map: ParsedRouteMap): ExpandedRoutePlacements {
  const items: StructurePlacement[] = [];
  const warnings: string[] = [];
  let explicitCount = 0;
  let repeaterInstanceCount = 0;
  let unresolvedKeyCount = 0;
  let truncatedRepeaterCount = 0;

  for (const p of map.placements) {
    if (!map.structures.has(p.structureKey)) {
      unresolvedKeyCount += 1;
      continue;
    }
    items.push(p);
    explicitCount += 1;
  }

  for (const rep of map.repeaters) {
    if (rep.structureKeys.length === 0) continue;
    const endD = rep.endDistance ?? map.maxDistance;
    const interval = Math.max(0.1, rep.interval);
    if (endD < rep.startDistance) continue;

    let stepIdx = 0;
    let d = rep.startDistance;
    for (; stepIdx < MAX_INSTANCES_PER_REPEATER; stepIdx += 1) {
      d = rep.startDistance + stepIdx * interval;
      if (endD > rep.startDistance ? d >= endD - 1e-6 : d > endD + 1e-6) break;
      const structKey = rep.structureKeys[stepIdx % rep.structureKeys.length]!;
      if (!map.structures.has(structKey)) {
        unresolvedKeyCount += 1;
        continue;
      }
      items.push({
        distance: d,
        structureKey: structKey,
        trackKey: rep.trackKey,
        x: rep.x,
        y: rep.y,
        z: rep.z,
        rx: rep.rx,
        ry: rep.ry,
        rz: rep.rz,
        tilt: rep.tilt,
        span: rep.span,
      });
      repeaterInstanceCount += 1;
    }

    if (stepIdx >= MAX_INSTANCES_PER_REPEATER && d < endD - 1e-6) {
      truncatedRepeaterCount += 1;
      warnings.push(
        `Repeater '${rep.key}' reached ${MAX_INSTANCES_PER_REPEATER} instance limit at ${d.toFixed(1)}m (end=${endD.toFixed(1)}m).`,
      );
    }
  }

  items.sort((a, b) => a.distance - b.distance);

  return {
    items,
    explicitCount,
    repeaterInstanceCount,
    unresolvedKeyCount,
    truncatedRepeaterCount,
    warnings,
  };
}

/**
 * Binary searches the first placement index with `distance >= targetDistance`.
 */
export function lowerBoundPlacement(items: readonly StructurePlacement[], targetDistance: number): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid]!.distance < targetDistance) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}
