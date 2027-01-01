import { describe, expect, it } from 'vitest';
import { zipSync } from 'fflate';
import { MemoryVfs, normalizePath, decodeBveText } from '../src/vfs/index.ts';
import { evaluateMapExpr, parseRouteMapFromVfs, parseStationListText } from '../src/parsers/map/index.ts';
import { auditVfs, inspectDirectXHeader } from '../src/audit/index.ts';
import { RouteAlignment } from '../src/route/alignment.ts';

describe('PR #26: Round-2 Audit Phase 2 — VFS, Audit, Map Parser & Alignment (15 items)', () => {
  it('R2-M01/R2-M02/R2-M03/R2-L01: streaming ZIP limit, clamped traversal, UTF-8 BOM priority, VFS collision warning', async () => {
    // R2-M01: Streaming Unzip enforces maxTotalBytes
    const bigPayload = new Uint8Array(4096).fill(65);
    const zipBytes = zipSync({ 'big.txt': bigPayload });
    await expect(
      MemoryVfs.fromZipBytes(zipBytes, 'bomb.zip', { maxTotalBytes: 1024 }),
    ).rejects.toThrow(/exceeds/);

    // R2-M02: normalizePath clamps leading `..` at VFS root
    expect(normalizePath('../../evil/file.txt')).toBe('evil/file.txt');
    expect(normalizePath('a/../../b.txt')).toBe('b.txt');

    // R2-M03: UTF-8 BOM wins over stale :shift_jis header
    const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
    const body = new TextEncoder().encode('BveTs Map 2.02:shift_jis\n# 日本語テスト\n');
    const combined = new Uint8Array(bom.length + body.length);
    combined.set(bom, 0);
    combined.set(body, bom.length);
    const decoded = decodeBveText(combined);
    expect(decoded.encoding).toBe('utf-8');
    expect(decoded.text).toContain('日本語テスト');
    expect(decoded.hadFallback).toBe(true);

    // R2-L01: Case-insensitive collision records warning on MemoryVfs
    const vfs = MemoryVfs.fromMap('collision', {
      'Route/Map.txt': 'first',
      'route/map.txt': 'second',
    });
    expect(vfs.warnings.length).toBe(1);
    expect(vfs.warnings[0]).toContain('collision');
  });

  it('R2-M04/R2-M05/R2-M06/R2-M07/R2-L03/R2-L04/R2-L06: expression escapes, unquoted +, Legacy state, PutBetween span/skip, distance-ordered Fog, CSV quotes', async () => {
    // R2-M04: Escaped backslash before closing quote
    const env = { distance: 0, variables: new Map() };
    expect(evaluateMapExpr("'C:\\\\dir\\\\' + 'file.txt'", env)).toBe('C:\\dir\\file.txt');

    // R2-M05/M06/M07/L03/L04
    const vfs = MemoryVfs.fromMap('map-p2', {
      'track+1.txt': 'BveTs Structure List 2.00\np, p.x\n',
      'map.txt': [
        'BveTs Map 2.02',
        'Structure.Load(track+1.txt);',
        '100;',
        'Legacy.Curve(400, 0.08);',
        'Legacy.Pitch(12);',
        '200;',
        'Curve.Interpolate();',
        'Gradient.Interpolate();',
        "Structure['p'].PutBetween(0, 1, 0);",
        "Structure['p'].PutBetween(0);", // missing 2nd track -> skippedPutBetweenCount++
        '300;',
        'Fog.Interpolate();', // out-of-order after 300m, inherits 100m fog once sorted
        '100;',
        'Fog.Interpolate(0.002, 0.5, 0.6, 0.7);',
      ].join('\n'),
    });
    const map = await parseRouteMapFromVfs(vfs, 'map.txt');
    expect(map.structures.has('p')).toBe(true); // track+1.txt loaded intact
    expect(map.curves[1]!.radius).toBe(400);
    expect(map.curves[1]!.cant).toBeCloseTo(0.08, 6);
    expect(map.gradients[1]!.gradient).toBe(12);
    expect(map.putBetweenCount).toBe(1);
    expect(map.skippedPutBetweenCount).toBe(1);
    expect(map.placements[0]!.span).toBe(0); // auto-span sentinel
    // Fog at 300m inherited 100m fog (0.002) after sorting
    const fog300 = map.fogs.find((f) => f.distance === 300);
    expect(fog300?.density).toBeCloseTo(0.002, 6);

    // R2-L06: RFC-4180 doubled quotes in CSV
    const stations = parseStationListText(
      'BveTs Station List 2.00\nsta1, "Station ""Alpha""", 12:00:00, 12:01:00\n',
    );
    expect(stations.get('sta1')?.name).toBe('Station "Alpha"');
  });

  it('R2-M08/R2-L05: auditor headerless map, Unicode $var, dynamic + Load skip, and comment-stripped .x template scan', async () => {
    const vfs = MemoryVfs.fromMap('audit-p2', {
      'Scenario.txt': 'BveTs Scenario 2.00:utf-8\nTitle = Test\nRoute = Map.txt\n',
      'Map.txt': [
        'BveTs Map 2.02:utf-8',
        '$距離 = 100;',
        "include 'sub.txt';",
        "Structure.Load('a' + 'b.txt');",
      ].join('\n'),
      // Headerless map starting directly at line 0
      'sub.txt': "0; Structure['x'].Put(0, 0, 0, 0, 0, 0, 0, 0, 0);\n",
    });
    const report = await auditVfs(vfs);
    expect(report.map.variableDeclarations).toBe(1);
    expect(report.map.statementCounts['Structure.Put']).toBe(1);
    expect(report.missingFiles).toHaveLength(0);

    // R2-L05: commented-out Mesh template is ignored
    const xBytes = new TextEncoder().encode(
      'xof 0303txt 0032\n// Mesh FakeMesh { }\n# Frame FakeFrame { }\nMaterial RealMat { }\n',
    );
    const hdr = inspectDirectXHeader(xBytes);
    expect(hdr.templates).toEqual(['Material']);
  });

  it('R2-M09/R2-L02: RK2 snaps to curvature/gradient knots and secondary track endpoint slope is not halved', async () => {
    const vfs = MemoryVfs.fromMap('align-p2', {
      'map.txt': [
        'BveTs Map 2.02',
        '0;',
        'Track[1].X.Interpolate(0);',
        '10;',
        'Track[1].X.Interpolate(2);', // linear slope dx/ds = 0.2
        '1.0;',
        'Gradient.Begin(50);', // mid-step knot inside [0, 2]
        '20;',
      ].join('\n'),
    });
    const map = await parseRouteMapFromVfs(vfs, 'map.txt');
    const alignment = new RouteAlignment(map, 2.0);
    // At s=2.0, gradient=50‰ started at s=1.0 -> y should be ~1.0 * sin(atan(0.05)) ≈ 0.04994
    const p2 = alignment.sampleOwnPose(2.0);
    expect(p2.y).toBeCloseTo(Math.sin(Math.atan(0.05)), 4);

    // At secondary track endpoint s=0, one-sided forward slope gives atan(0.2), NOT atan(0.1)
    const sec0 = alignment.sampleTrackPose('1', 0);
    expect(sec0.yaw).toBeCloseTo(Math.atan(0.2), 3);
  });
});
