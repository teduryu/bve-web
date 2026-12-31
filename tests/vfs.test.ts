import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  decodeBveText,
  extractHeaderEncoding,
  MemoryVfs,
  normalizePath,
  resolveRelativePath,
} from '../src/vfs/index.ts';

describe('vfs/path', () => {
  it('normalizes Windows backslashes, drive letters, and parent segments', () => {
    expect(normalizePath('C:\\Scenarios\\Route\\..\\Vehicle\\Panel.txt')).toBe(
      'Scenarios/Vehicle/Panel.txt',
    );
    expect(normalizePath('  "Route\\Structures\\rail.x"  ')).toBe('Route/Structures/rail.x');
  });

  it('resolves relative paths across directories', () => {
    expect(resolveRelativePath('Route/Map.txt', 'Structures.csv')).toBe('Route/Structures.csv');
    expect(resolveRelativePath('Route/Map.txt', '..\\Vehicle\\horn.wav')).toBe('Vehicle/horn.wav');
  });
});

describe('vfs/encoding', () => {
  it('extracts BVE header encoding including optional spaces around colon', () => {
    expect(extractHeaderEncoding('BveTs Map 2.02:shift_jis')).toBe('shift_jis');
    expect(extractHeaderEncoding('BveTs Map 2.02 : shift_jis')).toBe('shift_jis');
    expect(extractHeaderEncoding('BveTs Scenario 2.00:UTF-8')).toBe('utf-8');
    expect(extractHeaderEncoding('BveTs Scenario 2.00 : utf-8')).toBe('utf-8');
    expect(extractHeaderEncoding('BveTs Map 2.02')).toBeNull();
  });

  it('decodes explicit Shift_JIS header and falls back to Shift_JIS when header omitted', () => {
    // "駅" in Shift_JIS is 0x89 0x77
    const sjisWithHeader = new Uint8Array([
      ...new TextEncoder().encode('BveTs Map 2.02:shift_jis\n# '),
      0x89,
      0x77,
    ]);
    const res1 = decodeBveText(sjisWithHeader);
    expect(res1.encoding).toBe('shift_jis');
    expect(res1.hadFallback).toBe(false);
    expect(res1.text).toContain('駅');

    const sjisWithoutHeader = new Uint8Array([
      ...new TextEncoder().encode('BveTs Map 2.02\n# '),
      0x89,
      0x77,
    ]);
    const res2 = decodeBveText(sjisWithoutHeader);
    expect(res2.encoding).toBe('shift_jis');
    expect(res2.hadFallback).toBe(true);
    expect(res2.text).toContain('駅');
  });
});

describe('vfs/MemoryVfs', () => {
  it('performs case-insensitive and slash-agnostic lookups', async () => {
    const vfs = MemoryVfs.fromMap('test', {
      'Route\\Structures\\Rail.X': 'xof 0303txt 0032\n',
    });
    expect(vfs.has('route/structures/rail.x')).toBe(true);
    expect(vfs.has('ROUTE\\STRUCTURES\\RAIL.X')).toBe(true);
    const decoded = await vfs.readText('route/structures/rail.x');
    expect(decoded.text).toContain('xof 0303txt 0032');
  });

  it('extracts ZIP archives asynchronously and enforces size caps', async () => {
    const zipped = zipSync({
      'Demo/Scenario.txt': new TextEncoder().encode('BveTs Scenario 2.00:utf-8\nTitle = ZipTest'),
    });
    const vfs = await MemoryVfs.fromZipBytes(zipped, 'demo.zip');
    expect(vfs.has('demo/scenario.txt')).toBe(true);

    await expect(
      MemoryVfs.fromZipBytes(zipped, 'tiny-cap.zip', { maxTotalBytes: 4 }),
    ).rejects.toThrow(/exceeds maximum uncompressed size/);
  });
});
