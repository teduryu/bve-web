import { describe, expect, it } from 'vitest';
import { AudioBufferLruCache } from '../src/audio/index.ts';
import { parseRouteMapFromVfs } from '../src/parsers/map/index.ts';
import {
  parseMotorNoiseIndexText,
  parseMotorNoiseTableCsv,
  parseVehicleSoundText,
  sampleMotorNoiseChannel,
} from '../src/parsers/vehicle/index.ts';
import { MemoryVfs } from '../src/vfs/index.ts';

describe('MS3 Vehicle Sound & MotorNoise Parsers', () => {
  it('parses BVE 4/5/6 Sound.txt sections and resolves relative WAV paths', () => {
    const soundTxt = [
      'Version 1.0',
      '[Motor]',
      '0 = sound\\Motor0.wav',
      '15 = sound\\Motor15.wav',
      '[Run]',
      '0 = sound\\Run0.wav',
      '3 = sound\\Run3.wav',
      '[Flange]',
      '0 = sound\\Flange0.wav',
      '[Horn]',
      'Primary = sound\\Klaxon0.wav',
      'Secondary = sound\\Klaxon1.wav',
      '[Brake]',
      'BC Release High = sound\\Airhigh.wav',
      'BC Release = sound\\Air.wav',
      'BC Release Full = sound\\AirZero.wav',
      '[Brake Handle]',
      'Apply = sound\\b+.wav',
      'Release = sound\\b-.wav',
      '[Master Controller]',
      'Up = sound\\p+.wav',
      'Down = sound\\p-.wav',
      '[Reverser]',
      'On = sound\\re_on.wav',
      'Off = sound\\re_off.wav',
      '[Compressor]',
      'Attack = sound\\CpStart.wav',
      'Loop = sound\\CpLoop.wav',
      'Release = sound\\CpEnd.wav',
      '[Door]',
      'Open Left = sound\\DoorOpn.wav',
      'Close Left = sound\\DoorCls.wav',
    ].join('\n');

    const cfg = parseVehicleSoundText(soundTxt, 'veh/sound.txt');
    expect(cfg.motor.get(0)).toBe('veh/sound/Motor0.wav');
    expect(cfg.motor.get(15)).toBe('veh/sound/Motor15.wav');
    expect(cfg.run.get(3)).toBe('veh/sound/Run3.wav');
    expect(cfg.flange.get(0)).toBe('veh/sound/Flange0.wav');
    expect(cfg.horn.primary).toBe('veh/sound/Klaxon0.wav');
    expect(cfg.horn.secondary).toBe('veh/sound/Klaxon1.wav');
    expect(cfg.brake.bcReleaseFull).toBe('veh/sound/AirZero.wav');
    expect(cfg.brakeHandle.apply).toBe('veh/sound/b+.wav');
    expect(cfg.masterController.up).toBe('veh/sound/p+.wav');
    expect(cfg.reverser.on).toBe('veh/sound/re_on.wav');
    expect(cfg.compressor.loop).toBe('veh/sound/CpLoop.wav');
    expect(cfg.door.openLeft).toBe('veh/sound/DoorOpn.wav');
  });

  it('parses MotorNoise.txt and sparse MotorNoise CSV tables with linear channel interpolation', () => {
    const idx = parseMotorNoiseIndexText(
      ['[Power]', 'Volume = PowerVol.csv', 'Frequency = PowerFreq.csv', '[Brake]', 'Volume = BrakeVol.csv'].join(
        '\n',
      ),
    );
    expect(idx.powerVolumePath).toBe('PowerVol.csv');
    expect(idx.powerFrequencyPath).toBe('PowerFreq.csv');
    expect(idx.brakeVolumePath).toBe('BrakeVol.csv');
    expect(idx.brakeFrequencyPath).toBeNull();

    const csv = [
      'Bvets Motor Noise Table 0.01,,,,',
      '#,0,1,2,15',
      '0,0.2,,,1',
      '3.6,1,0,,',
      '6.0,0,1,,0',
    ].join('\n');

    const table = parseMotorNoiseTableCsv(csv);
    expect(table.channels.get(0)).toHaveLength(3);
    expect(table.channels.get(15)).toHaveLength(2);

    // Channel 0 volume at 1.8 km/h = midpoint between (0, 0.2) and (3.6, 1.0) = 0.6
    expect(sampleMotorNoiseChannel(table.channels.get(0), 1.8, 'volume')).toBeCloseTo(0.6, 4);
    // Channel 15 volume at 3.0 km/h = midpoint between (0, 1.0) and (6.0, 0.0) = 0.5
    expect(sampleMotorNoiseChannel(table.channels.get(15), 3.0, 'volume')).toBeCloseTo(0.5, 4);
    // Channel 1 volume below its first defined speed (3.6) = 0
    expect(sampleMotorNoiseChannel(table.channels.get(1), 1.0, 'volume')).toBe(0);

    // Frequency table linearly extrapolates past its last defined speed (BVE 5/6 MotorNoise spec)
    const freqCsv = ['Bvets Motor Noise Table 0.01,,', '#,3', '0,0', '12.1,1'].join('\n');
    const freqTable = parseMotorNoiseTableCsv(freqCsv);
    expect(sampleMotorNoiseChannel(freqTable.channels.get(3), 18.15, 'frequency')).toBeCloseTo(1.5, 4);
  });
});

describe('MS3 Route Sound / Sound3D Parsing & LRU Cache', () => {
  it('parses Sound.Load, Sound3D.Load, Sound.Play, Sound3D.Put, RollingNoise & FlangeNoise', async () => {
    const vfs = MemoryVfs.fromMap('sound-route', {
      'Sounds.txt': ['BveTs Sound List 1.00', 'bell1,snd\\bell1.wav'].join('\n'),
      'Sounds3D.txt': ['BveTs Sound List 0.01', 'crossing,snd\\crossing.wav,3'].join('\n'),
      'Map.txt': [
        'BveTs Map 1.00',
        '0;',
        'Sound.Load(Sounds.txt);',
        'Sound3D.Load(Sounds3D.txt);',
        'RollingNoise.Change(3);',
        'FlangeNoise.Change(1);',
        '150;',
        'Sound[bell1].Play();',
        '300;',
        'Sound3D[crossing].Put(-3.8, 2.5);',
      ].join('\n'),
    });

    const parsed = await parseRouteMapFromVfs(vfs, 'Map.txt');
    expect(parsed.sounds.get('bell1')).toBe('snd/bell1.wav');
    expect(parsed.sounds3D.get('crossing')).toBe('snd/crossing.wav');
    expect(parsed.soundTriggers).toEqual([{ distance: 150, soundKey: 'bell1' }]);
    expect(parsed.sound3DPlacements).toEqual([
      { distance: 300, soundKey: 'crossing', x: -3.8, y: 2.5 },
    ]);
    expect(parsed.rollingNoiseChanges).toEqual([{ distance: 0, index: 3 }]);
    expect(parsed.flangeNoiseChanges).toEqual([{ distance: 0, index: 1 }]);
  });

  it('evicts least-recently-used entries when AudioBufferLruCache exceeds entry or byte budget', () => {
    const cache = new AudioBufferLruCache(2 * 1024 * 1024, 4);
    const dummy = (id: number) => ({ id }) as unknown as AudioBuffer;

    cache.put('a.wav', dummy(1), 600_000);
    cache.put('b.wav', dummy(2), 600_000);
    cache.put('c.wav', dummy(3), 600_000);
    // Touch 'a.wav' so 'b.wav' becomes the oldest
    expect(cache.getSync('a.wav')).toBeDefined();

    // Adding 'd.wav' (600KB) exceeds 2MB (2.4MB > 2.097MB), evicting 'b.wav'
    cache.put('d.wav', dummy(4), 600_000);
    expect(cache.getSync('b.wav')).toBeUndefined();
    expect(cache.getSync('a.wav')).toBeDefined();
    expect(cache.getStats().evictions).toBeGreaterThanOrEqual(1);
  });
});
