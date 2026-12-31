import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { trackPoseToThreeMatrix } from '../src/render/routeTransform.ts';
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
    // Half-open [0, 1000): main_rail step 5 -> 200 instances; poles step 50 -> 20 instances; +1 explicit Put
    expect(expanded.explicitCount).toBe(1);
    expect(expanded.repeaterInstanceCount).toBe(200 + 20);
    expect(expanded.unresolvedKeyCount).toBe(0);
    expect(expanded.items[0]!.distance).toBe(0);
    expect(expanded.items[expanded.items.length - 1]!.distance).toBe(995);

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

  it('supports BveTs Map 1.00 unquoted filenames, Japanese track keys, Legacy.Curve/Pitch, and Put0/Begin0', async () => {
    const vfs = MemoryVfs.fromMap('map100-route', {
      'Structures_exp.txt':
        'BveTs Structure List 1.00\nRail0,\nRail246, structures\\rail.x\nFormL1, structures\\form.x\n',
      'Stations_exp.txt': 'BveTs Station List 1.00\nsta0, 渋谷（２）\n',
      'Map.txt': `BveTs Map 1.00
Structure.Load(Structures_exp.txt);
Station.Load(Stations_exp.txt);
0;
Curve.Gauge(1.067);
925;
Legacy.Curve(-300, 0.05);
Legacy.Pitch(15);
Track[日比ルート].Position(4.0, 0.5);
Repeater[Rail0].Begin0(0, 1, 25, 25, Rail246);
Structure[FormL1].Put0(日比ルート, 1, 25);
Structure[FormL1].PutBetween(0, 1);
995;
Station[sta0].Put(-1, -4, 4);
1025;
Repeater[Rail0].End();
`,
    });

    const parsed = await parseRouteMapFromVfs(vfs, 'Map.txt');
    expect(parsed.structures.size).toBe(2);
    expect(parsed.structures.get('rail246')?.filePath).toBe('structures/rail.x');
    expect(parsed.stationStops[0]).toMatchObject({ distance: 995, stationKey: 'sta0', name: '渋谷（２）' });
    expect(parsed.putBetweenCount).toBe(1);
    expect(parsed.skippedPutBetweenCount).toBe(0);
    expect(parsed.curves).toHaveLength(1);
    expect(parsed.curves[0]?.radius).toBe(-300);
    expect(parsed.gradients[0]?.gradient).toBe(15);
    expect(parsed.placements[0]?.trackKey).toBe('日比ルート');

    const expanded = expandRoutePlacements(parsed);
    // [925, 1025) step 25 -> 925, 950, 975, 1000 = 4 repeater instances + 1 explicit Put0
    expect(expanded.repeaterInstanceCount).toBe(4);
    expect(expanded.explicitCount).toBe(2);

    const alignment = new RouteAlignment(parsed, 2.0);
    const pSub = alignment.sampleTrackPose('日比ルート', 950);
    const pOwn = alignment.sampleOwnPose(950);
    expect(pSub.y - pOwn.y).toBeCloseTo(0.5, 3);
  });

  it('aligns 25m chord-span structures end-to-end on tight R=+350m curves without lateral stepping', async () => {
    const vfs = MemoryVfs.fromMap('curve-chord-test', {
      'Map.txt': [
        'BveTs Map 2.02:utf-8',
        '0;',
        'Curve.Begin(350, 0);',
        '100;',
        'Curve.End();',
      ].join('\n'),
    });

    const parsed = await parseRouteMapFromVfs(vfs, 'Map.txt');
    const alignment = new RouteAlignment(parsed, 1.0);

    const span = 25;
    const p0 = alignment.sampleTrackChordPose('0', 0, span);
    const pNext = alignment.sampleTrackPose('0', span);

    // Project a 25m straight rail forward along chord yaw from p0
    const endX = p0.x + span * Math.sin(p0.yaw);
    const endZ = p0.z + span * Math.cos(p0.yaw);
    const gap = Math.hypot(endX - pNext.x, endZ - pNext.z);

    // Without chord orientation, R=350m over 25m has a ~0.89m lateral step; with chord, < 0.02m.
    expect(gap).toBeLessThan(0.02);
  });

  it('banks positive cant inward (clockwise looking forward) on right curves', () => {
    const mat = trackPoseToThreeMatrix(
      {
        s: 0,
        x: 0,
        y: 0,
        z: 0,
        yaw: 0,
        pitch: 0,
        roll: 0.1, // Positive cant on R > 0 right curve
        curvature: 1 / 350,
        gradientPermille: 0,
        cant: 0.105,
      },
      3,
    );
    const up = new THREE.Vector3(0, 1, 0).applyMatrix4(mat);
    const right = new THREE.Vector3(1, 0, 0).applyMatrix4(mat);
    // Looking forward (-Z), top of train tilts RIGHT (+X) and right rail drops DOWN (-Y)
    expect(up.x).toBeGreaterThan(0.05);
    expect(right.y).toBeLessThan(-0.05);
  });
});
