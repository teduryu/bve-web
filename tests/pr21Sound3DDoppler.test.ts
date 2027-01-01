import { describe, expect, it } from 'vitest';
import { computeDopplerPitchRatio } from '../src/audio/index.ts';
import { parseAiTrainFile, parseRouteMapFromVfs } from '../src/parsers/map/index.ts';
import { AiTrainManager } from '../src/sim/index.ts';
import { MemoryVfs } from '../src/vfs/index.ts';

describe('PR #21 — MS9 2/2: Spatial Sound3D refDistance, Doppler & AI Train [sound3d] (A-06)', () => {
  it('parses Sound3D.Load 3rd-column reference distance and bvets train [sound3d] blocks', async () => {
    const trainTxt = [
      'bvets train 1.00',
      '[structure]',
      'key = AiCar0',
      'distance = 0',
      'z = 0',
      'span = 20',
      '[sound3d]',
      'key = ai_motor',
      'distance = -10',
      'x = 0.5',
      'y = 1.2',
      '[sound3d]',
      'key = ai_run',
      'distance = -30',
    ].join('\n');

    const parsedTrain = parseAiTrainFile(trainTxt);
    expect(parsedTrain.cars).toHaveLength(1);
    expect(parsedTrain.sounds3D).toHaveLength(2);
    expect(parsedTrain.sounds3D[0]).toEqual({
      soundKey: 'ai_motor',
      distance: -10,
      x: 0.5,
      y: 1.2,
    });
    expect(parsedTrain.sounds3D[1]).toEqual({
      soundKey: 'ai_run',
      distance: -30,
      x: 0,
      y: 1.5,
    });

    const vfs = MemoryVfs.fromMap('pr21-sound3d', {
      'sounds3d.csv': [
        'BveTs Sound List 0.01',
        'crossing,snd\\crossing.wav,4.5',
        'ai_motor,snd\\aimotor.wav,12',
        'ai_run,snd\\airun.wav',
      ].join('\n'),
      'ai.txt': trainTxt,
      'map.txt': [
        'BveTs Map 2.02',
        '0;',
        'Sound3D.Load(sounds3d.csv);',
        'Train.Add(exp1, ai.txt, 1, -1);',
        '500;',
        'Train[exp1].Stop(2.5, 0, 3.6, 72);',
      ].join('\n'),
    });

    const parsedMap = await parseRouteMapFromVfs(vfs, 'map.txt');
    expect(parsedMap.sounds3D.get('crossing')).toBe('snd/crossing.wav');
    expect(parsedMap.sounds3DRefDistances.get('crossing')).toBeCloseTo(4.5, 5);
    expect(parsedMap.sounds3DRefDistances.get('ai_motor')).toBeCloseTo(12, 5);
    expect(parsedMap.sounds3DRefDistances.has('ai_run')).toBe(false);
    expect(parsedMap.aiTrains[0]?.sounds3D).toHaveLength(2);
  });

  it('computes classical Doppler pitch ratio for static Sound3D and oncoming AI trains', () => {
    // Static crossing 50m ahead, player approaching at 30 m/s -> pitch > 1.0
    const approachingStatic = computeDopplerPitchRatio(50, 3, 2, 0, 30);
    expect(approachingStatic).toBeGreaterThan(1.08);
    expect(approachingStatic).toBeLessThan(1.1);

    // Same crossing 50m behind, player receding at 30 m/s -> pitch < 1.0
    const recedingStatic = computeDopplerPitchRatio(-50, 3, 2, 0, 30);
    expect(recedingStatic).toBeGreaterThan(0.9);
    expect(recedingStatic).toBeLessThan(0.92);

    // Oncoming AI train (-25 m/s) 50m ahead, player approaching (+25 m/s) -> stronger upward shift
    const approachingAi = computeDopplerPitchRatio(50, 4, 1.5, -25, 25);
    expect(approachingAi).toBeGreaterThan(1.15);

    // Oncoming AI train (-25 m/s) 50m behind, player receding (+25 m/s) -> stronger downward shift
    const recedingAi = computeDopplerPitchRatio(-50, 4, 1.5, -25, 25);
    expect(recedingAi).toBeLessThan(0.87);

    // Co-located (<0.25m) returns 1.0 cleanly without NaN
    expect(computeDopplerPitchRatio(0, 0, 0, -25, 25)).toBe(1.0);
  });

  it('AiTrainManager emits active [sound3d] instances with signed track velocity for Doppler', () => {
    const mgr = new AiTrainManager([
      {
        key: 'oncoming1',
        filePath: 'ai.txt',
        trackKey: '1',
        direction: -1,
        enableTimeSec: null,
        cars: [{ structureKey: 'car0', distance: 0, z: 0, span: 20 }],
        sounds3D: [{ soundKey: 'ai_motor', distance: -10, x: 0, y: 1.5 }],
        stops: [
          { distance: 400, decelKmhPerSec: 2.5, stopDurationSec: 0, accelKmhPerSec: 3.6, maxSpeedKmh: 72 },
        ],
      },
    ]);

    mgr.step(0.1, 100, 43200);
    for (let i = 0; i < 20; i++) {
      mgr.step(0.1, 100, 43200 + (i + 1) * 0.1);
    }
    const emitters = mgr.getActiveSounds3D();
    expect(emitters).toHaveLength(1);
    expect(emitters[0]!.soundKey).toBe('ai_motor');
    // Oncoming train moving in -1 direction has negative signed track velocity
    expect(emitters[0]!.velocityTrackMs).toBeLessThan(0);
    // Sound offset -10 trails behind head in +distance direction for dir=-1
    expect(emitters[0]!.distanceM).toBeGreaterThan(395);
  });
});
