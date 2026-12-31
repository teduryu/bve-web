import { describe, expect, it } from 'vitest';
import {
  lightDirectionToThreePosition,
  parseAiTrainFileText,
  parseBveHeaderLine,
  parseRouteMapFromVfs,
  parseSignalListText,
  parseStationListText,
  parseStructureListText,
  RouteEnvironmentSampler,
} from '../src/parsers/map/index.ts';
import { MemoryVfs } from '../src/vfs/index.ts';

function vfsFromTexts(files: Record<string, string>): MemoryVfs {
  const map: Record<string, Uint8Array> = {};
  const encoder = new TextEncoder();
  for (const [k, v] of Object.entries(files)) {
    map[k] = encoder.encode(v);
  }
  return MemoryVfs.fromMap('pr12-test', map);
}

describe('PR #12: Map Environment Events & Parser Foundations (R-01..R-03, R-05, R-16..R-18, R-21)', () => {
  it('R-01 / R-02 / R-03: parses and samples Background.Change, Fog.Interpolate, Legacy.Fog, and distance-indexed Light.*', async () => {
    const vfs = vfsFromTexts({
      'route/map.txt': `BveTs Map 2.02:utf-8
0;
Background.Change('bg_sky');
Light.Ambient(0.6, 0.6, 0.7);
Light.Diffuse(1.0, 0.95, 0.9);
Light.Direction(0.5, 0.0);
Fog.Interpolate(0.001, 0.8, 0.85, 0.9);
500;
Fog.Interpolate();
1000;
Background.Change('bg_tunnel');
Light.Ambient(0.15, 0.15, 0.2);
Light.Diffuse(0.2, 0.2, 0.25);
Light.Direction(1.0, 1.5707963);
Fog.Interpolate(0.005, 0.1, 0.1, 0.1);
1500;
Legacy.Fog(10, 500, 120, 130, 140);
`,
    });

    const map = await parseRouteMapFromVfs(vfs, 'route/map.txt');
    const sampler = new RouteEnvironmentSampler(map);

    // R-01: Background
    expect(sampler.sampleBackground(-50)).toBe('bg_sky');
    expect(sampler.sampleBackground(0)).toBe('bg_sky');
    expect(sampler.sampleBackground(999)).toBe('bg_sky');
    expect(sampler.sampleBackground(1000)).toBe('bg_tunnel');

    // R-02: Fog.Interpolate hold (0..500) -> linear interpolation (500..1000) -> Legacy.Fog linear (1500)
    const fogAt250 = sampler.sampleFog(250);
    expect(fogAt250.kind).toBe('exp');
    expect(fogAt250.density).toBeCloseTo(0.001, 6);
    expect(fogAt250.r).toBeCloseTo(0.8, 5);

    const fogAt750 = sampler.sampleFog(750);
    expect(fogAt750.kind).toBe('exp');
    expect(fogAt750.density).toBeCloseTo(0.003, 6);
    expect(fogAt750.r).toBeCloseTo(0.45, 5);
    expect(fogAt750.b).toBeCloseTo(0.5, 5);

    const fogAt1600 = sampler.sampleFog(1600);
    expect(fogAt1600.kind).toBe('linear');
    expect(fogAt1600.start).toBe(10);
    expect(fogAt1600.end).toBe(500);
    expect(fogAt1600.r).toBeCloseTo(120 / 255, 5);

    // R-03: Distance-indexed Light + Light.Direction LH->RH conversion
    const lightAt100 = sampler.sampleLight(100);
    expect(lightAt100.ambient).toEqual([0.6, 0.6, 0.7]);
    expect(lightAt100.diffuse).toEqual([1.0, 0.95, 0.9]);
    expect(lightAt100.direction).toEqual([0.5, 0.0]);

    const lightAt1200 = sampler.sampleLight(1200);
    expect(lightAt1200.ambient).toEqual([0.15, 0.15, 0.2]);
    expect(lightAt1200.diffuse).toEqual([0.2, 0.2, 0.25]);
    expect(lightAt1200.direction[0]).toBeCloseTo(1.0, 5);

    const [lx, ly, lz] = lightDirectionToThreePosition(0, 0, 100);
    expect(lx).toBeCloseTo(0, 5);
    expect(ly).toBeCloseTo(0, 5);
    expect(lz).toBeCloseTo(-100, 5);
  });

  it('R-05: parses and samples CabIlluminance, JointNoise, Adhesion, and Irregularity', async () => {
    const vfs = vfsFromTexts({
      'route/map.txt': `BveTs Map 1.00
0;
Adhesion.Change(0.2808, 0, 0.00643);
Irregularity.Change(0.0012, 0.0008, 0.0005, 50, 50, 50);
CabIlluminance.Set(1.0);
100;
CabIlluminance.Set(0.2);
JointNoise.Play(0);
200;
CabIlluminance.Interpolate(1.0);
JointNoise.Play(2);
`,
    });

    const map = await parseRouteMapFromVfs(vfs, 'route/map.txt');
    const sampler = new RouteEnvironmentSampler(map);

    expect(map.cabIlluminances).toHaveLength(3);
    expect(sampler.sampleCabIlluminance(50)).toBeCloseTo(1.0, 5);
    expect(sampler.sampleCabIlluminance(100)).toBeCloseTo(0.2, 5);
    expect(sampler.sampleCabIlluminance(150)).toBeCloseTo(0.6, 5);
    expect(sampler.sampleCabIlluminance(250)).toBeCloseTo(1.0, 5);

    expect(map.jointNoises).toEqual([
      { distance: 100, index: 0 },
      { distance: 200, index: 2 },
    ]);

    expect(sampler.sampleAdhesion(50)).toEqual({
      distance: 0,
      a: 0.2808,
      b: 0,
      c: 0.00643,
    });
    expect(sampler.sampleIrregularity(50)).toEqual({
      distance: 0,
      x: 0.0012,
      y: 0.0008,
      r: 0.0005,
      lx: 50,
      ly: 50,
      lr: 50,
    });
  });

  it('R-16: evaluates string concatenation in evalStringOrRaw while preserving unquoted filenames', async () => {
    const vfs = vfsFromTexts({
      'route/Structures_exp.txt': `BveTs Structure List 1.00
pole_1, pole1.x
bg_01, bg01.x
`,
      'route/map.txt': `BveTs Map 2.02
$idx = 1;
$pfx = 'bg_';
0;
Structure.Load(Structures_exp.txt);
Background.Change($pfx + '0' + $idx);
Structure['pole_' + $idx].Put(0, 1, 0, 0, 0, 0, 0, 0, 10);
`,
    });

    const map = await parseRouteMapFromVfs(vfs, 'route/map.txt');
    expect(map.structures.has('pole_1')).toBe(true);
    expect(map.backgrounds[0]?.structureKey).toBe('bg_01');
    expect(map.placements[0]?.structureKey).toBe('pole_1');
  });

  it('R-17 / R-21: parses BveTs headers and does not drop line 0 when header is omitted', async () => {
    const h = parseBveHeaderLine('BveTs Map 2.02 : shift_jis');
    expect(h).toEqual({
      kind: 'map',
      version: '2.02',
      encoding: 'shift_jis',
      raw: 'BveTs Map 2.02 : shift_jis',
    });

    // Headerless map still parses line 0 and records a warning
    const vfs = vfsFromTexts({
      'route/no_header.txt': `0; Background.Change(sky0);`,
    });
    const map = await parseRouteMapFromVfs(vfs, 'route/no_header.txt');
    expect(map.header).toBeNull();
    expect(map.backgrounds).toEqual([{ distance: 0, structureKey: 'sky0' }]);
    expect(map.warnings.some((w) => w.includes('missing BveTs header'))).toBe(true);

    // Headerless list files preserve line 0
    const structs = parseStructureListText('rail0, rail0.x\nrail1, rail1.x', 'route/s.txt');
    expect(structs.size).toBe(2);
    expect(structs.has('rail0')).toBe(true);

    const stations = parseStationListText('st0, Shibuya, 08:00:00, 08:00:30, 20');
    expect(stations.size).toBe(1);
    expect(stations.get('st0')?.name).toBe('Shibuya');

    const signals = parseSignalListText('sig0, s_red, s_green');
    expect(signals.size).toBe(1);

    const cars = parseAiTrainFileText('[structure]\nkey = car0\ndistance = 0\nz = 20\nspan = 20');
    expect(cars).toHaveLength(1);
  });

  it('R-18: rand() is deterministic across repeated parses of the same map', async () => {
    const vfs = vfsFromTexts({
      'route/rand_map.txt': `BveTs Map 2.02
0;
$a = rand(10);
$b = rand();
Structure['tree'].Put(0, $a, $b, 0, 0, 0, 0, 0, 5);
`,
    });

    const m1 = await parseRouteMapFromVfs(vfs, 'route/rand_map.txt');
    const m2 = await parseRouteMapFromVfs(vfs, 'route/rand_map.txt');
    expect(m1.placements[0]?.x).toBe(m2.placements[0]?.x);
    expect(m1.placements[0]?.y).toBe(m2.placements[0]?.y);
    expect(m1.placements[0]?.x).toBeGreaterThanOrEqual(0);
    expect(m1.placements[0]?.x).toBeLessThan(10);
  });
});
