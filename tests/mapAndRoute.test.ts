import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { evaluateMapExpr, parseRouteMapFromVfs } from '../src/parsers/map/index.ts';
import { placementToThreeMatrix } from '../src/render/index.ts';
import { expandRoutePlacements, lowerBoundPlacement, RouteAlignment } from '../src/route/index.ts';
import { MemoryVfs } from '../src/vfs/index.ts';

function loadDiskFixture(rootDir: string): MemoryVfs {
  const files: Record<string, Uint8Array> = {};
  function walk(dir: string): void {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else {
        files[relative(rootDir, full)] = new Uint8Array(readFileSync(full));
      }
    }
  }
  walk(rootDir);
  return MemoryVfs.fromMap('minimal-route', files);
}

describe('parsers/map/expression', () => {
  it('evaluates variables, distance, arithmetic precedence, and math functions', () => {
    const env = {
      distance: 250,
      variables: new Map<string, number | string>([['step', 25]]),
    };
    expect(evaluateMapExpr('10 + 2 * $step', env)).toBe(60);
    expect(evaluateMapExpr('(distance - 50) / 4', env)).toBe(50);
    expect(evaluateMapExpr('-abs(-12.5)', env)).toBe(-12.5);
    expect(evaluateMapExpr('floor(3.9) + cos(0)', env)).toBe(4);
  });
});

describe('parsers/map & route/alignment', () => {
  it('parses minimal-route Map.txt + SubMap.txt, expands repeaters, and integrates curves & gradients', async () => {
    const fixtureDir = join(process.cwd(), 'public', 'fixtures', 'minimal-route');
    const vfs = loadDiskFixture(fixtureDir);

    const parsed = await parseRouteMapFromVfs(vfs, 'Route/Map.txt');
    expect(parsed.scannedFiles).toEqual(['Route/Map.txt', 'Route/SubMap.txt']);
    expect(parsed.gauge).toBeCloseTo(1.067);
    expect(parsed.minDistance).toBe(0);
    expect(parsed.maxDistance).toBe(1000);
    expect(parsed.structures.get('rail')?.filePath).toBe('Route/Structures/rail.x');
    expect(parsed.structures.get('pole')?.filePath).toBe('Route/Structures/pole.x');
    expect(parsed.stationStops).toHaveLength(2);
    expect(parsed.repeaters).toHaveLength(2);
    expect(parsed.placements).toHaveLength(1); // pole from SubMap.txt at 450m

    const expanded = expandRoutePlacements(parsed);
    // main_rail: 0..1000 step 5 -> 201 instances; poles: 0..1000 step 50 -> 21 instances; +1 explicit Put
    expect(expanded.explicitCount).toBe(1);
    expect(expanded.repeaterInstanceCount).toBe(201 + 21);
    expect(expanded.unresolvedKeyCount).toBe(0);
    expect(expanded.items[0]!.distance).toBe(0);
    expect(expanded.items[expanded.items.length - 1]!.distance).toBe(1000);

    // Binary search check
    const idx500 = lowerBoundPlacement(expanded.items, 500);
    expect(expanded.items[idx500]!.distance).toBeGreaterThanOrEqual(500);
    expect(expanded.items[idx500 - 1]!.distance).toBeLessThan(500);

    // Alignment integration checks
    const alignment = new RouteAlignment(parsed, 2.0);
    const p0 = alignment.sampleOwnPose(0);
    expect(p0.x).toBeCloseTo(0);
    expect(p0.y).toBeCloseTo(0);
    expect(p0.z).toBeCloseTo(0);

    // After 10‰ gradient (150m..750m), elevation should rise significantly
    const p600 = alignment.sampleOwnPose(600);
    expect(p600.y).toBeGreaterThan(4.0);
    // Positive R=400m curve (300m..700m) bends right (+X, positive yaw)
    expect(p600.yaw).toBeGreaterThan(0.5);
    expect(p600.x).toBeGreaterThan(50);

    // Secondary track 'up' has X=3.8m offset
    const pUp = alignment.sampleTrackPose('up', 300);
    const pOwn = alignment.sampleOwnPose(300);
    const lateralDist = Math.hypot(pUp.x - pOwn.x, pUp.z - pOwn.z);
    expect(lateralDist).toBeCloseTo(3.8, 1);

    // Three.js placement matrix should be right-handed (det ≈ +1) and negate Z
    const firstPlacement = expanded.items[0]!;
    const mat = placementToThreeMatrix(p600, firstPlacement);
    expect(mat.determinant()).toBeCloseTo(1, 3);
    const pos = new THREE.Vector3().setFromMatrixPosition(mat);
    expect(pos.x).toBeCloseTo(p600.x, 3);
    expect(pos.y).toBeCloseTo(p600.y, 3);
    expect(pos.z).toBeCloseTo(-p600.z, 3);
  });

  it('supports BVE5 legacy syntax (Legacy.Curve, Legacy.Pitch, Track.Position, Structure.Put0, PutBetween skip)', async () => {
    const vfs = MemoryVfs.fromMap('legacy-route', {
      'Structures.csv': 'BveTs Structure List 2.00:utf-8\nrail, rail.x\nwall, wall.x\n',
      'Map.txt': `BveTs Map 2.02:utf-8
0;
Structure.Load('Structures.csv');
Curve.Gauge(1.067);
Legacy.Curve(300, 0.05);
Legacy.Pitch(15);
Track['sub'].Position(4.0, 0.5);
Repeater['r'].Begin0('0', 3, 5, 10, 'rail');
Structure['wall'].Put0('sub', 3, 5);
Structure['wall'].PutBetween(0, 1);
100;
Repeater['r'].End();
`,
    });

    const parsed = await parseRouteMapFromVfs(vfs, 'Map.txt');
    expect(parsed.skippedPutBetweenCount).toBe(1);
    expect(parsed.curves).toHaveLength(1);
    expect(parsed.curves[0]?.kind).toBe('legacy');
    expect(parsed.curves[0]?.radius).toBe(300);
    expect(parsed.gradients).toHaveLength(1);
    expect(parsed.gradients[0]?.gradient).toBe(15);
    expect(parsed.placements).toHaveLength(1);
    expect(parsed.placements[0]?.trackKey).toBe('sub');

    const alignment = new RouteAlignment(parsed, 2.0);
    const p100 = alignment.sampleOwnPose(100);
    expect(p100.y).toBeCloseTo(1.5, 1); // 100m * 15‰ ≈ 1.5m
    expect(p100.yaw).toBeCloseTo(100 / 300, 2);

    const pSub = alignment.sampleTrackPose('sub', 50);
    const pOwn = alignment.sampleOwnPose(50);
    expect(pSub.y - pOwn.y).toBeCloseTo(0.5, 3);
  });
});
