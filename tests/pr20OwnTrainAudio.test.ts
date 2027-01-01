import { describe, expect, it } from 'vitest';
import {
  atsSoundCommandToLinearGain,
  collectCrossedDistanceEvents,
  computeMotorNoiseGainAndPitch,
  resolveDoorSoundAndPan,
  selectBrakeReleaseClip,
  TrainAudioEngine,
} from '../src/audio/index.ts';
import { parseVehicleSoundText, type MotorNoiseConfig } from '../src/parsers/vehicle/index.ts';
import {
  ATS_SOUND_CONTINUE,
  ATS_SOUND_PLAY,
  ATS_SOUND_PLAYLOOPING,
  ATS_SOUND_STOP,
} from '../src/sim/index.ts';

describe('PR #20 — MS9 1/2: Own-Train Audio Completeness', () => {
  it('A-01: converts [Ats] dB attenuation (-9999..-1) via 10^(cmd/2000) and handles stop/play/continue', () => {
    expect(atsSoundCommandToLinearGain(ATS_SOUND_STOP, 1.0)).toBe(0);
    expect(atsSoundCommandToLinearGain(ATS_SOUND_PLAYLOOPING, 1.0)).toBe(1.0);
    expect(atsSoundCommandToLinearGain(ATS_SOUND_PLAY, 0.8)).toBe(0.8);
    expect(atsSoundCommandToLinearGain(ATS_SOUND_CONTINUE, 1.0)).toBeNull();

    // -600 hundredths of a dB = -6 dB -> 10^(-600/2000) = 10^(-0.3) ≈ 0.50119
    expect(atsSoundCommandToLinearGain(-600, 1.0)).toBeCloseTo(Math.pow(10, -0.3), 4);
    // -2000 hundredths of a dB = -20 dB -> 10^(-1) = 0.1
    expect(atsSoundCommandToLinearGain(-2000, 1.0)).toBeCloseTo(0.1, 5);
    // -9999 hundredths of a dB ≈ -100 dB -> ~1e-5
    expect(atsSoundCommandToLinearGain(-9999, 1.0)).toBeCloseTo(Math.pow(10, -9999 / 2000), 6);
  });

  it('A-02 & A-07: parses [Switch], [Others], [AirSpring], [Breaker], [Brake] Emergency, and [Horn] Loop/Release', () => {
    const soundTxt = [
      'BveTs Vehicle Sound 3.01',
      '[Switch]',
      '0 = snd\\Point0.wav',
      '2 = snd\\Point2.wav',
      '[Others]',
      'Noise = snd\\Loop.wav',
      'Shoe = snd\\Rub.wav',
      '[AirSpring]',
      'Air High = snd\\SpringHi.wav',
      'Air Low = snd\\SpringLo.wav',
      '[Breaker]',
      'On = snd\\LbOn.wav',
      'Off = snd\\LbOff.wav',
      '[Brake]',
      'BC Release High = snd\\AirHigh.wav',
      'BC Release = snd\\Air.wav',
      'BC Release Full = snd\\AirZero.wav',
      'Emergency = snd\\EbAir.wav',
      '[Horn]',
      'Primary = snd\\Klaxon0.wav',
      'Primary Loop = snd\\Klaxon0_loop.wav',
      'Primary Release = snd\\Klaxon0_end.wav',
      'Secondary = snd\\Klaxon1.wav',
      'Music = snd\\MusicHorn.wav',
    ].join('\n');

    const cfg = parseVehicleSoundText(soundTxt, 'veh/sound.txt');
    expect(cfg.switch.get(0)).toBe('veh/snd/Point0.wav');
    expect(cfg.switch.get(2)).toBe('veh/snd/Point2.wav');
    expect(cfg.others.noise).toBe('veh/snd/Loop.wav');
    expect(cfg.others.shoe).toBe('veh/snd/Rub.wav');
    expect(cfg.airSpring.airHigh).toBe('veh/snd/SpringHi.wav');
    expect(cfg.airSpring.airLow).toBe('veh/snd/SpringLo.wav');
    expect(cfg.breaker.on).toBe('veh/snd/LbOn.wav');
    expect(cfg.breaker.off).toBe('veh/snd/LbOff.wav');
    expect(cfg.brake.emergency).toBe('veh/snd/EbAir.wav');
    expect(cfg.horn.primaryLoop).toBe('veh/snd/Klaxon0_loop.wav');
    expect(cfg.horn.primaryRelease).toBe('veh/snd/Klaxon0_end.wav');
    expect(cfg.horn.music).toBe('veh/snd/MusicHorn.wav');

    // A-07: BC pressure high vs normal vs full release clip selection
    expect(selectBrakeReleaseClip(cfg.brake, 0, 260, 300)).toBe('veh/snd/AirZero.wav');
    expect(selectBrakeReleaseClip(cfg.brake, 3, 220, 300)).toBe('veh/snd/AirHigh.wav');
    expect(selectBrakeReleaseClip(cfg.brake, 2, 120, 300)).toBe('veh/snd/Air.wav');
  });

  it('A-05: MotorNoise uses continuous gain without 0.3 step floor, independent brake tables, and relaxed playbackRate (>8x)', () => {
    const motorNoise: MotorNoiseConfig = {
      powerVolume: {
        channels: new Map([[0, [{ speedKmh: 0, value: 1 }, { speedKmh: 100, value: 1 }]]]),
      },
      powerFrequency: {
        channels: new Map([[0, [{ speedKmh: 0, value: 0 }, { speedKmh: 10, value: 2 }]]]),
      },
      brakeVolume: null, // omitted -> braking must stay silent (independent from power)
      brakeFrequency: null,
    };

    // Low current (1.2 A): continuous ramp (~1% of maxGain), no 0.3 step jump
    const lowCur = computeMotorNoiseGainAndPitch(1.2, 50, 0, motorNoise, 1.0);
    expect(lowCur.targetVol).toBeCloseTo(1.2 / 120, 5);
    expect(lowCur.targetVol).toBeLessThan(0.02);

    // High speed (60 km/h): extrapolated frequency = 12.0 > old 8x clamp!
    const hiSpeed = computeMotorNoiseGainAndPitch(120, 60, 0, motorNoise, 1.0);
    expect(hiSpeed.targetVol).toBeCloseTo(1.0, 5);
    expect(hiSpeed.pitch).toBeCloseTo(12.0, 4);

    // Regenerative braking with no [Brake] table -> silent (independent from [Power])
    const regenSilent = computeMotorNoiseGainAndPitch(-60, 50, 0, motorNoise, 1.0);
    expect(regenSilent.targetVol).toBe(0);
  });

  it('A-14: resolves door open/close WAV clip and stereo pan from platform doorSide', () => {
    const doorCfg = {
      openLeft: 'door_ol.wav',
      openRight: 'door_or.wav',
      closeLeft: 'door_cl.wav',
      closeRight: 'door_cr.wav',
    };

    expect(resolveDoorSoundAndPan(doorCfg, false, -1)).toEqual({ clip: 'door_ol.wav', pan: -0.75 });
    expect(resolveDoorSoundAndPan(doorCfg, true, -1)).toEqual({ clip: 'door_cl.wav', pan: -0.75 });
    expect(resolveDoorSoundAndPan(doorCfg, false, 1)).toEqual({ clip: 'door_or.wav', pan: 0.75 });
    expect(resolveDoorSoundAndPan(doorCfg, true, 1)).toEqual({ clip: 'door_cr.wav', pan: 0.75 });
    expect(resolveDoorSoundAndPan(doorCfg, true, 0)).toEqual({ clip: 'door_cl.wav', pan: 0 });
  });

  it('A-02 & A-18: triggers Sound.Play and JointNoise.Play on both forward and low-speed reverse crossings', () => {
    const events = [
      { distance: 100, key: 'a' },
      { distance: 105, key: 'b' },
      { distance: 120, key: 'c' },
    ];

    // Forward crossing [98 -> 106] hits 100 and 105
    expect(collectCrossedDistanceEvents(events, 98, 106).map((e) => e.key)).toEqual(['a', 'b']);

    // Reverse crossing [106 -> 99] hits 100 and 105
    expect(collectCrossedDistanceEvents(events, 106, 99).map((e) => e.key)).toEqual(['a', 'b']);

    // Stationary or large scrubber teleport (> 25m) produces no spurious triggers
    expect(collectCrossedDistanceEvents(events, 100, 100)).toEqual([]);
    expect(collectCrossedDistanceEvents(events, 50, 150)).toEqual([]);
    expect(collectCrossedDistanceEvents(events, 150, 50)).toEqual([]);
  });

  it('A-08 & A-16: TrainAudioEngine startHorn/stopHorn and dispose are safe without AudioContext', () => {
    const engine = new TrainAudioEngine();
    expect(() => engine.startHorn('primary')).not.toThrow();
    expect(() => engine.stopHorn('primary')).not.toThrow();
    expect(() => engine.dispose()).not.toThrow();
  });
});
