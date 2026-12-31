import { describe, expect, it } from 'vitest';
import { parseRouteMapFromVfs } from '../src/parsers/map/index.ts';
import {
  deformPutBetweenVertex,
  resolveSignalAspectStructureKey,
} from '../src/render/index.ts';
import { expandRoutePlacements, RouteAlignment } from '../src/route/index.ts';
import { MemoryVfs } from '../src/vfs/index.ts';

function vfsFromTexts(files: Record<string, string>): MemoryVfs {
  const map: Record<string, Uint8Array> = {};
  const enc = new TextEncoder();
  for (const [k, v] of Object.entries(files)) {
    map[k] = enc.encode(v);
  }
  return MemoryVfs.fromMap('pr14-test', map);
}

describe('PR #14: PutBetween Deformation, Track Alignment, Repeater & Signal Fallback (R-04, R-11, R-12, R-15, R-19)', () => {
  it('R-04: deformPutBetweenVertex handles signed lateral taper and flag=0 vertical Y-shear', () => {
    const params = {
      span: 25,
      startRelX: 4.0,
      startRelY: 0.0,
      endRelX: 6.0,
      endRelY: 1.0,
      flag: 0,
    };

    // At zBve = 0 (vzThree = 0): no X taper, no Y shear
    const [x0, y0] = deformPutBetweenVertex(4.0, 2.0, 0, params);
    expect(x0).toBeCloseTo(4.0, 5);
    expect(y0).toBeCloseTo(2.0, 5);

    // At zBve = 25 (vzThree = -25) on track2 edge (vx = 4.0 -> u = 1.0): X widens to 6.0, Y shears by +1.0
    const [x1, y1] = deformPutBetweenVertex(4.0, 2.0, -25, params);
    expect(x1).toBeCloseTo(6.0, 5);
    expect(y1).toBeCloseTo(3.0, 5);

    // At midpoint (vx = 2.0 -> u = 0.5) at zBve = 12.5 (t = 0.5): targetRelX=5.0 -> vx=2.5, targetRelY=0.5 -> +0.25
    const [xm, ym] = deformPutBetweenVertex(2.0, 2.0, -12.5, params);
    expect(xm).toBeCloseTo(2.5, 5);
    expect(ym).toBeCloseTo(2.25, 5);

    // With flag = 1 (X only): Y must remain unchanged
    const [xf1, yf1] = deformPutBetweenVertex(4.0, 2.0, -25, { ...params, flag: 1 });
    expect(xf1).toBeCloseTo(6.0, 5);
    expect(yf1).toBeCloseTo(2.0, 5);
  });

  it('R-11 / R-12: Track[].X/Y.Interpolate supports circular-arc radius and dynamic finite-difference step on short spans', async () => {
    const vfs = vfsFromTexts({
      'route/map.txt': `BveTs Map 2.02
0;
Track['1'].X.Interpolate(4.0, 200);
20;
Track['1'].X.Interpolate(4.0);
22;
Track['1'].X.Interpolate(6.0);
`,
    });

    const map = await parseRouteMapFromVfs(vfs, 'route/map.txt');
    const alignment = new RouteAlignment(map, 1.0);

    // R-11: At midpoint d = 10m with R = 200m, L = 20m: sagitta = -(10 * 10) / (2 * 200) = -0.25m -> x = 3.75m
    const midPose = alignment.sampleTrackPose('1', 10);
    expect(midPose.x).toBeCloseTo(3.75, 3);

    // R-12: On short 2m turnout segment (20..22m, dx/ds = 1.0 -> yaw = atan(1) = 45deg),
    // dynamic dStep <= 0.5m captures the true slope rather than smearing across d=20..22 with dStep=2.0
    const turnoutPose = alignment.sampleTrackPose('1', 21);
    expect(turnoutPose.yaw).toBeCloseTo(Math.atan(1.0), 2);
  });

  it('R-15: Repeater supports sub-0.5m intervals (down to 0.1m) and reports truncation warnings instead of silent drop', async () => {
    const vfs = vfsFromTexts({
      'route/structs.txt': `BveTs Structure List 1.00
bolt, bolt.x
`,
      'route/map.txt': `BveTs Map 2.02
0;
Structure.Load('structs.txt');
Repeater['bolts'].Begin0(0, 0, 0.2, 0.2, 'bolt');
2;
Repeater['bolts'].End();
`,
    });

    const map = await parseRouteMapFromVfs(vfs, 'route/map.txt');
    const expanded = expandRoutePlacements(map);
    // 0..2m at 0.2m interval = 10 instances (old 0.5m clamp would only produce 4)
    expect(expanded.repeaterInstanceCount).toBe(10);
    expect(expanded.truncatedRepeaterCount).toBe(0);
    expect(expanded.warnings).toHaveLength(0);
  });

  it('R-19: resolveSignalAspectStructureKey falls back fail-safe to nearest more-restrictive aspect', () => {
    // Only Stop(0), Caution(2), and Clear(4) defined (inserted out of order on purpose)
    const aspects = new Map<number, string>([
      [4, 'sig_green'],
      [2, 'sig_yellow'],
      [0, 'sig_red'],
    ]);

    expect(resolveSignalAspectStructureKey(aspects, 4)).toBe('sig_green');
    // Aspect 3 (Reduced) is missing -> must fall back to Caution(2), NOT Clear(4)
    expect(resolveSignalAspectStructureKey(aspects, 3)).toBe('sig_yellow');
    // Aspect 1 (Warning) is missing -> must fall back to Stop(0)
    expect(resolveSignalAspectStructureKey(aspects, 1)).toBe('sig_red');
    // Negative aspect -> lowest defined aspect Stop(0)
    expect(resolveSignalAspectStructureKey(aspects, -1)).toBe('sig_red');
  });
});
