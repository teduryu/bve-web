import { describe, expect, it, vi } from 'vitest';
import {
  AudioBufferLruCache,
  TrainAudioEngine,
  computeDopplerPitchRatio,
} from '../src/audio/index.ts';
import type { ParsedRouteMap } from '../src/parsers/map/index.ts';
import {
  createDefaultPerformanceTable,
  createDefaultVehicleParameters,
  parseVehicleSoundText,
  type LoadedVehicleSpec,
  type MotorNoiseConfig,
} from '../src/parsers/vehicle/index.ts';
import { TrainPhysicsEngine } from '../src/sim/trainPhysics.ts';
import { MemoryVfs } from '../src/vfs/index.ts';

function makeVfs(entries: Record<string, Uint8Array>, label = 'vfs'): MemoryVfs {
  return MemoryVfs.fromMap(label, entries);
}

function createFakeAudioContext(options?: {
  state?: AudioContextState;
  currentTime?: number;
  decodeImpl?: (ab: ArrayBuffer) => Promise<AudioBuffer>;
}) {
  const sources: Array<{
    buffer: AudioBuffer | null;
    loop: boolean;
    startAt: number | undefined;
    stopped: boolean;
    playbackRate: {
      value: number;
      cancelScheduledValues: ReturnType<typeof vi.fn>;
      setValueAtTime: ReturnType<typeof vi.fn>;
      setTargetAtTime: ReturnType<typeof vi.fn>;
    };
  }> = [];
  const panners: Array<{
    panningModel: string;
    distanceModel: string;
    refDistance: number;
    maxDistance: number;
    rolloffFactor: number;
    positionX: { value: number; setTargetAtTime: ReturnType<typeof vi.fn> };
    positionY: { value: number; setTargetAtTime: ReturnType<typeof vi.fn> };
    positionZ: { value: number; setTargetAtTime: ReturnType<typeof vi.fn> };
  }> = [];

  const ctx = {
    state: (options?.state ?? 'running') as AudioContextState,
    currentTime: options?.currentTime ?? 10.0,
    destination: {},
    createGain: vi.fn(() => ({
      gain: {
        value: 1,
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
        setTargetAtTime: vi.fn(),
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
    })),
    createStereoPanner: vi.fn(() => ({
      pan: { value: 0 },
      connect: vi.fn(),
      disconnect: vi.fn(),
    })),
    createPanner: vi.fn(() => {
      const p = {
        panningModel: 'equalpower',
        distanceModel: 'inverse',
        refDistance: 1,
        maxDistance: 10000,
        rolloffFactor: 1,
        positionX: { value: 0, setTargetAtTime: vi.fn() },
        positionY: { value: 0, setTargetAtTime: vi.fn() },
        positionZ: { value: 0, setTargetAtTime: vi.fn() },
        connect: vi.fn(),
        disconnect: vi.fn(),
      };
      panners.push(p);
      return p;
    }),
    createBufferSource: vi.fn(() => {
      const rec = {
        buffer: null as AudioBuffer | null,
        loop: false,
        startAt: undefined as number | undefined,
        stopped: false,
        playbackRate: {
          value: 1,
          cancelScheduledValues: vi.fn(),
          setValueAtTime: vi.fn(),
          setTargetAtTime: vi.fn(),
        },
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn((when?: number) => {
          rec.startAt = when;
        }),
        stop: vi.fn(() => {
          rec.stopped = true;
        }),
        onended: null as null | (() => void),
      };
      sources.push(rec);
      return rec;
    }),
    decodeAudioData: vi.fn(
      options?.decodeImpl ??
        (async (ab: ArrayBuffer) => {
          const tag = new Uint8Array(ab)[0] ?? 1;
          return { length: 44100, numberOfChannels: 1, duration: tag * 0.5 } as unknown as AudioBuffer;
        }),
    ),
    close: vi.fn(),
  };

  return {
    ctx: ctx as unknown as AudioContext,
    rawCtx: ctx,
    sources,
    panners,
  };
}

function attachFakeCtx(engine: TrainAudioEngine, ctx: AudioContext): void {
  (engine as unknown as { ctx: AudioContext; masterGain: GainNode }).ctx = ctx;
  (engine as unknown as { masterGain: GainNode }).masterGain = ctx.createGain();
}

function makeMinimalRouteMap(overrides?: Partial<ParsedRouteMap>): ParsedRouteMap {
  return {
    entryPath: 'Route/Map.txt',
    header: null,
    scannedFiles: ['Route/Map.txt'],
    minDistance: 0,
    maxDistance: 1000,
    gauge: 1.067,
    structures: new Map(),
    stationsByKey: new Map(),
    stationStops: [],
    curves: [],
    gradients: [],
    trackOffsets: [],
    placements: [],
    repeaters: [],
    fogs: [],
    light: { ambient: [0.5, 0.5, 0.5], diffuse: [1, 1, 1], direction: [0, 1] },
    lightAmbients: [],
    lightDiffuses: [],
    lightDirections: [],
    backgrounds: [],
    cabIlluminances: [],
    jointNoises: [],
    adhesions: [],
    irregularities: [],
    sounds: new Map(),
    sounds3D: new Map(),
    sounds3DRefDistances: new Map(),
    soundTriggers: [],
    sound3DPlacements: [],
    rollingNoiseChanges: [],
    flangeNoiseChanges: [],
    signalSpeedLimits: new Map(),
    sections: [],
    beacons: [],
    preTrainPasses: [],
    speedLimits: [],
    aiTrains: [],
    signalDefinitions: new Map(),
    signalPlacements: [],
    putBetweenCount: 0,
    skippedPutBetweenCount: 0,
    warnings: [],
    ...overrides,
  };
}

function makeVehicleSpec(soundText: string, motorNoise: MotorNoiseConfig | null = null): LoadedVehicleSpec {
  return {
    vehiclePath: 'Vehicle/Vehicle.txt',
    parameters: createDefaultVehicleParameters(),
    performance: createDefaultPerformanceTable(),
    panel: null,
    sound: parseVehicleSoundText(soundText, 'Vehicle/Sound.txt'),
    motorNoise,
    warnings: [],
  };
}

const FLAT_POSE = {
  s: 0,
  x: 0,
  y: 0,
  z: 0,
  yaw: 0,
  pitch: 0,
  roll: 0,
  curvature: 0,
  gradientPermille: 0,
  cant: 0,
};

describe('PR #30 — Round-2 Audit Phase 5 (Audio Engine & Test Suite Hardening)', () => {
  it('R2-M38: splits routeVfs and vehicleVfs so loading a separate vehicle VFS does not break route audio or wipe route cache', async () => {
    const routeVfs = makeVfs({ 'Route/chime.wav': new Uint8Array([3]) }, 'route-vfs');
    const vehicleVfs = makeVfs({ 'Vehicle/horn.wav': new Uint8Array([2]) }, 'vehicle-vfs');
    const { ctx, sources } = createFakeAudioContext();

    const engine = new TrainAudioEngine();
    attachFakeCtx(engine, ctx);

    const map = makeMinimalRouteMap({
      sounds: new Map([['dep', 'Route/chime.wav']]),
    });
    engine.setRoute(routeVfs, map);
    engine.playRouteSound('dep');
    await new Promise((r) => setTimeout(r, 15));
    expect(sources).toHaveLength(1);
    expect(engine.getCacheStats().entries).toBe(1);

    // Loading a vehicle from a different VFS must keep route cache & routeVfs intact
    engine.setVehicle(
      vehicleVfs,
      makeVehicleSpec(['BveTs Vehicle Sound 3.00', '[Horn]', 'Primary = horn.wav'].join('\n')),
    );
    expect(engine.getCacheStats().entries).toBe(1);

    engine.playRouteSound('dep');
    engine.playHorn('primary');
    await new Promise((r) => setTimeout(r, 15));
    expect(sources).toHaveLength(3);

    engine.dispose();
  });

  it('R2-M39: playOneShot guards against vehicle/route generation change and suspended context after await', async () => {
    let resolveDecode!: (buf: AudioBuffer) => void;
    const { ctx, rawCtx, sources } = createFakeAudioContext({
      decodeImpl: () =>
        new Promise<AudioBuffer>((resolve) => {
          resolveDecode = resolve;
        }),
    });

    const vfs = makeVfs({ 'Vehicle/horn.wav': new Uint8Array([1]) }, 'veh');
    const engine = new TrainAudioEngine();
    attachFakeCtx(engine, ctx);
    engine.setVehicle(
      vfs,
      makeVehicleSpec(['BveTs Vehicle Sound 3.00', '[Horn]', 'Primary = horn.wav'].join('\n')),
    );

    // Start one-shot, then swap vehicle before decode completes -> stale one-shot must not start
    engine.playHorn('primary');
    await new Promise((r) => setTimeout(r, 5));
    engine.setVehicle(vfs, null);
    resolveDecode({ length: 100, numberOfChannels: 1, duration: 0.5 } as unknown as AudioBuffer);
    await new Promise((r) => setTimeout(r, 15));
    expect(sources).toHaveLength(0);

    // Also test ctx becoming suspended during await
    let resolveDecode2!: (buf: AudioBuffer) => void;
    rawCtx.decodeAudioData = vi.fn(
      () =>
        new Promise<AudioBuffer>((resolve) => {
          resolveDecode2 = resolve;
        }),
    );
    engine.setVehicle(
      vfs,
      makeVehicleSpec(['BveTs Vehicle Sound 3.00', '[Horn]', 'Primary = horn.wav'].join('\n')),
    );
    // Clear cache by re-instantiating or using a new file path
    const vfs2 = makeVfs({ 'Vehicle/horn2.wav': new Uint8Array([2]) }, 'veh2');
    engine.setVehicle(
      vfs2,
      makeVehicleSpec(['BveTs Vehicle Sound 3.00', '[Horn]', 'Primary = horn2.wav'].join('\n')),
    );
    engine.playHorn('primary');
    await new Promise((r) => setTimeout(r, 5));
    rawCtx.state = 'suspended';
    resolveDecode2({ length: 100, numberOfChannels: 1, duration: 0.5 } as unknown as AudioBuffer);
    await new Promise((r) => setTimeout(r, 15));
    expect(sources).toHaveLength(0);

    engine.dispose();
  });

  it('R2-M40: compressor audio is driven by t.compressorRunning even when mrKpa delta is 0', async () => {
    const vfs = makeVfs({
      'Vehicle/cp_loop.wav': new Uint8Array([2]),
      'Vehicle/cp_rel.wav': new Uint8Array([1]),
    });
    const { ctx, sources } = createFakeAudioContext();
    const engine = new TrainAudioEngine();
    attachFakeCtx(engine, ctx);
    const spec = makeVehicleSpec(
      ['BveTs Vehicle Sound 3.00', '[Compressor]', 'Loop = cp_loop.wav', 'Release = cp_rel.wav'].join('\n'),
    );
    engine.setVehicle(vfs, spec);

    const baseTel = new TrainPhysicsEngine(spec).getTelemetry();
    engine.update({ ...baseTel, mrKpa: 700, compressorRunning: false }, FLAT_POSE);
    engine.update({ ...baseTel, mrKpa: 700, compressorRunning: true }, FLAT_POSE);
    await new Promise((r) => setTimeout(r, 15));

    const loopVoice = sources.find((s) => s.loop);
    expect(loopVoice).toBeDefined();
    expect(loopVoice?.stopped).toBe(false);

    engine.update({ ...baseTel, mrKpa: 700, compressorRunning: false }, FLAT_POSE);
    await new Promise((r) => setTimeout(r, 15));
    expect(loopVoice?.stopped).toBe(true);
    // Release one-shot played
    expect(sources.some((s) => !s.loop)).toBe(true);

    engine.dispose();
  });

  it('R2-L39 & R2-M42: horn guards loadingHorns & non-running ctx, and plays attack -> loop -> release', async () => {
    const vfs = makeVfs({
      'Vehicle/h_atk.wav': new Uint8Array([1]),
      'Vehicle/h_loop.wav': new Uint8Array([2]),
      'Vehicle/h_rel.wav': new Uint8Array([1]),
    });
    const { ctx, rawCtx, sources } = createFakeAudioContext({ state: 'suspended' });
    const engine = new TrainAudioEngine();
    attachFakeCtx(engine, ctx);
    engine.setVehicle(
      vfs,
      makeVehicleSpec(
        [
          'BveTs Vehicle Sound 3.00',
          '[Horn]',
          'Primary = h_atk.wav',
          'Primary Loop = h_loop.wav',
          'Primary Release = h_rel.wav',
        ].join('\n'),
      ),
    );

    // Suspended ctx must not start horn
    engine.startHorn('primary');
    await new Promise((r) => setTimeout(r, 15));
    expect(sources).toHaveLength(0);

    // Running ctx: duplicate startHorn calls during decode must only spawn one attack + one loop
    rawCtx.state = 'running';
    engine.startHorn('primary');
    engine.startHorn('primary');
    await new Promise((r) => setTimeout(r, 20));
    expect(sources.filter((s) => s.loop)).toHaveLength(1);
    expect(sources.filter((s) => !s.loop)).toHaveLength(1);

    // stopHorn fades out attack + loop and triggers release clip
    engine.stopHorn('primary');
    await new Promise((r) => setTimeout(r, 20));
    expect(sources[0]?.stopped).toBe(true);
    expect(sources[1]?.stopped).toBe(true);
    expect(sources).toHaveLength(3);

    engine.dispose();
  });

  it('R2-L40: computeDopplerPitchRatio guards against NaN, Infinity, and non-positive speedOfSoundMs', () => {
    expect(computeDopplerPitchRatio(Number.NaN, 0, 0, 10, 10)).toBe(1.0);
    expect(computeDopplerPitchRatio(10, Number.POSITIVE_INFINITY, 0, 10, 10)).toBe(1.0);
    expect(computeDopplerPitchRatio(10, 0, 0, Number.NaN, 0)).toBe(1.0);
    expect(computeDopplerPitchRatio(10, 0, 0, 0, 10, 0)).toBe(1.0);
    expect(computeDopplerPitchRatio(10, 0, 0, 0, 10, -340)).toBe(1.0);
  });

  it('R2-L41: setVehicle resets lastAirSpringTimeSec so new vehicle can immediately play air-spring audio', async () => {
    const vfs = makeVfs({ 'Vehicle/airhigh.wav': new Uint8Array([1]) });
    const { ctx, rawCtx, sources } = createFakeAudioContext({ currentTime: 10.0 });
    const engine = new TrainAudioEngine();
    attachFakeCtx(engine, ctx);
    const spec = makeVehicleSpec(
      ['BveTs Vehicle Sound 3.00', '[AirSpring]', 'Air High = airhigh.wav'].join('\n'),
    );
    engine.setVehicle(vfs, spec);

    const baseTel = new TrainPhysicsEngine(spec).getTelemetry();
    engine.update({ ...baseTel, doorsClosed: false }, FLAT_POSE);
    engine.update({ ...baseTel, doorsClosed: true }, FLAT_POSE);
    await new Promise((r) => setTimeout(r, 15));
    expect(sources).toHaveLength(1);

    // Same currentTime (within 2s cooldown), but switching vehicle must reset lastAirSpringTimeSec
    rawCtx.currentTime = 10.5;
    engine.setVehicle(vfs, spec);
    engine.update({ ...baseTel, doorsClosed: false }, FLAT_POSE);
    engine.update({ ...baseTel, doorsClosed: true }, FLAT_POSE);
    await new Promise((r) => setTimeout(r, 15));
    expect(sources).toHaveLength(2);

    engine.dispose();
  });

  it('R2-M41 & R2-M42: runtime tests for 3D/AI spatial audio, motor pitch-snap, and AudioBufferLruCache error handling', async () => {
    const vfs = makeVfs({
      'Route/crossing.wav': new Uint8Array([2]),
      'Route/ai_motor.wav': new Uint8Array([2]),
      'Vehicle/m0.wav': new Uint8Array([2]),
    });
    const { ctx, sources, panners } = createFakeAudioContext();
    const engine = new TrainAudioEngine();
    attachFakeCtx(engine, ctx);

    const map = makeMinimalRouteMap({
      sounds3D: new Map([
        ['crossing', 'Route/crossing.wav'],
        ['aimotor', 'Route/ai_motor.wav'],
      ]),
      sounds3DRefDistances: new Map([
        ['crossing', 12],
        ['aimotor', 15],
      ]),
      sound3DPlacements: [{ distance: 50, soundKey: 'crossing', x: 5, y: 1 }],
    });
    engine.setRoute(vfs, map);

    const motorNoise: MotorNoiseConfig = {
      powerVolume: {
        channels: new Map([[0, [{ speedKmh: 0, value: 1 }, { speedKmh: 100, value: 1 }]]]),
      },
      powerFrequency: {
        channels: new Map([[0, [{ speedKmh: 0, value: 0.5 }, { speedKmh: 100, value: 2.5 }]]]),
      },
      brakeVolume: null,
      brakeFrequency: null,
    };
    const spec = makeVehicleSpec(
      ['BveTs Vehicle Sound 3.00', '[Motor]', '0 = m0.wav'].join('\n'),
      motorNoise,
    );
    engine.setVehicle(vfs, spec);
    await new Promise((r) => setTimeout(r, 20));

    // Motor voice preloaded; first audible frame must snap playbackRate (cancelScheduledValues + setValueAtTime)
    const motorSrc = sources[0]!;
    const baseTel = new TrainPhysicsEngine(spec).getTelemetry();
    engine.update({ ...baseTel, distanceM: 20, speedMs: 10, speedKmh: 36, currentA: 120 }, FLAT_POSE);
    expect(motorSrc.playbackRate.cancelScheduledValues).toHaveBeenCalledTimes(1);
    expect(motorSrc.playbackRate.setValueAtTime).toHaveBeenCalledTimes(1);

    // Subsequent audible frame must smoothly ramp via setTargetAtTime (no second snap)
    engine.update({ ...baseTel, distanceM: 21, speedMs: 11, speedKmh: 39.6, currentA: 120 }, FLAT_POSE);
    expect(motorSrc.playbackRate.setValueAtTime).toHaveBeenCalledTimes(1);
    expect(motorSrc.playbackRate.setTargetAtTime).toHaveBeenCalled();

    // Route 3D sound + AI train 3D spatial sound
    engine.updateAiSounds3D(
      [
        {
          id: 'ai-0',
          soundKey: 'aimotor',
          distanceM: 70,
          relX: -4,
          relY: 0,
          velocityTrackMs: -20,
        },
      ],
      21,
      11,
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(panners.length).toBe(2);
    expect(panners[0]?.refDistance).toBe(12);
    expect(panners[1]?.refDistance).toBe(15);

    // AudioBufferLruCache error handling: missing file and decode rejection return null cleanly
    const cache = new AudioBufferLruCache();
    const missing = await cache.getOrLoad(ctx, vfs, 'Route/nonexistent.wav');
    expect(missing).toBeNull();

    const failingCtx = {
      decodeAudioData: vi.fn(async () => {
        throw new Error('corrupt wav');
      }),
    } as unknown as AudioContext;
    const broken = await cache.getOrLoad(failingCtx, vfs, 'Route/crossing.wav');
    expect(broken).toBeNull();
    const brokenAgain = await cache.getOrLoad(failingCtx, vfs, 'Route/crossing.wav');
    expect(brokenAgain).toBeNull();
    expect(failingCtx.decodeAudioData).toHaveBeenCalledTimes(1);
    expect(cache.getStats().bytes).toBe(0);

    engine.dispose();
  });
});
