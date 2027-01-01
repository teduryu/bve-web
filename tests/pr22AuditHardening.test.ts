import { describe, expect, it, vi } from 'vitest';
import { AudioBufferLruCache, TrainAudioEngine } from '../src/audio/index.ts';
import { auditVfs } from '../src/audit/index.ts';
import { tokenizeDirectXBinary } from '../src/parsers/directx/binaryTokenizer.ts';
import { evaluateMapExpr, isEscapedQuote, splitMapArgs } from '../src/parsers/map/expression.ts';
import { parseRouteMapFromVfs } from '../src/parsers/map/index.ts';
import {
  createDefaultPerformanceTable,
  createDefaultVehicleParameters,
  parsePanelText,
  parseVehicleParametersText,
  parseVehicleSoundText,
  type LoadedVehicleSpec,
} from '../src/parsers/vehicle/index.ts';
import { AiTrainManager } from '../src/sim/aiTrainManager.ts';
import { ATS_SOUND_PLAYLOOPING, ATS_SOUND_STOP } from '../src/sim/safety/types.ts';
import { TrainPhysicsEngine } from '../src/sim/trainPhysics.ts';
import { MemoryVfs } from '../src/vfs/index.ts';

function makeVfs(entries: Record<string, string | Uint8Array>, label = 'test-vfs'): MemoryVfs {
  return MemoryVfs.fromMap(label, entries);
}

describe('PR #22 Audit Hardening — Critical & High Fixes', () => {
  it('C-1: TrainPhysicsEngine jerkLimit works properly in reverse traction and reverse braking', () => {
    const params = createDefaultVehicleParameters();
    params.control.jerkLimitMs3 = 1.2;
    const engine = new TrainPhysicsEngine({ parameters: params, performance: createDefaultPerformanceTable() });
    engine.reset(100, true);
    engine.setReverser(-1);
    engine.setBrakeNotch(0);
    engine.setPowerNotch(3);

    for (let i = 0; i < 60; i++) {
      engine.step(0.05, 0, 0);
    }
    const afterReverseAccel = engine.getTelemetry();
    expect(afterReverseAccel.speedMs).toBeLessThan(-1.0);
    expect(afterReverseAccel.distanceM).toBeLessThan(99);

    // Apply service brake while moving in reverse: must decelerate toward 0 (not accelerate forward)
    const speedBeforeBrake = afterReverseAccel.speedMs;
    engine.setPowerNotch(0);
    engine.setBrakeNotch(4);
    for (let i = 0; i < 40; i++) {
      engine.step(0.05, 0, 0);
    }
    const afterReverseBrake = engine.getTelemetry();
    expect(afterReverseBrake.speedMs).toBeGreaterThan(speedBeforeBrake);
    expect(afterReverseBrake.speedMs).toBeLessThanOrEqual(0);
  });

  it('H-1: BrakeNotchCount < 7 without PressureRates regenerates linear pressure rates', () => {
    const txt = [
      'BveTs Vehicle Parameters 2.00',
      '[Cab]',
      'BrakeNotchCount = 5',
      'PowerNotchCount = 4',
    ].join('\n');
    const parsed = parseVehicleParametersText(txt);
    expect(parsed.brakeNotchCount).toBe(5);
    expect(parsed.bcPressureRates).toHaveLength(7); // 0, B1..B5, EB
    expect(parsed.bcPressureRates[5]).toBeCloseTo(1.0, 5);
    expect(parsed.bcPressureRates[6]).toBeCloseTo(1.25, 5);
  });

  it('H-2: [CL] automatic air brake caps BC pressure to maxBcPressurePa * rate (no 2.47x EB spike)', () => {
    const params = parseVehicleParametersText(
      [
        'BveTs Vehicle Parameters 2.00',
        '[CL]',
        'MaximumPressure = 300000',
        'BrakeCylinderRatio = 2.5',
      ].join('\n'),
    );
    const engine = new TrainPhysicsEngine({ parameters: params, performance: createDefaultPerformanceTable() });
    engine.reset(0, true);
    engine.setBrakeNotch(params.brakeNotchCount); // full service
    for (let i = 0; i < 120; i++) engine.step(0.05, 0, 0);
    expect(engine.getTelemetry().bcKpa).toBeLessThanOrEqual(300.5);

    engine.applyEmergencyBrake();
    for (let i = 0; i < 120; i++) engine.step(0.05, 0, 0);
    expect(engine.getTelemetry().bcKpa).toBeLessThanOrEqual(375.5);
    expect(engine.getTelemetry().bcKpa).toBeGreaterThan(350);
  });

  it('H-3: tokenizeDirectXBinary peeks after TOKEN_STRING so TOKEN_CBRACE is never consumed', () => {
    // Build binary body containing: TOKEN_OBRACE (10), TOKEN_STRING (2) "a.png", TOKEN_CBRACE (11)
    const strBytes = new TextEncoder().encode('a.png');
    const body = new Uint8Array(2 + 2 + 4 + strBytes.length + 2);
    const dv = new DataView(body.buffer);
    let o = 0;
    dv.setUint16(o, 10, true); o += 2; // TOKEN_OBRACE
    dv.setUint16(o, 2, true); o += 2;  // TOKEN_STRING
    dv.setUint32(o, strBytes.length, true); o += 4;
    body.set(strBytes, o); o += strBytes.length;
    dv.setUint16(o, 11, true); // TOKEN_CBRACE directly after TOKEN_STRING (no semicolon)

    const tokens = tokenizeDirectXBinary(body, 32);
    expect(tokens.map((t) => t.kind)).toEqual(['lbrace', 'string', 'rbrace']);
    expect(tokens[1]?.value).toBe('a.png');
  });

  it('H-7: Map expressions and parser support Japanese/Unicode $variable names without collision', async () => {
    const env = { distance: 0, variables: new Map<string, number | string>() };
    env.variables.set('距離', 120);
    env.variables.set('速度', 85);
    expect(evaluateMapExpr('$距離 + $速度', env)).toBe(205);

    const vfs = makeVfs({
      'Route/Map.txt': [
        'BveTs Map 2.02',
        '$開始 = 100;',
        '$増分 = 50;',
        '$開始 + $増分;',
        'Curve.Begin(400);',
      ].join('\n'),
    });
    const parsed = await parseRouteMapFromVfs(vfs, 'Route/Map.txt');
    expect(parsed.curves).toHaveLength(1);
    expect(parsed.curves[0]?.distance).toBe(150);
  });

  it('H-8: Quote closing uses odd-backslash parity so trailing backslashes do not swallow arguments', async () => {
    expect(isEscapedQuote('"foo\\\\"', 6)).toBe(false);
    expect(isEscapedQuote('"foo\\"', 5)).toBe(true);

    const args = splitMapArgs("'dir\\\\', 'next', 42");
    expect(args).toEqual(["'dir\\\\'", "'next'", '42']);

    const vfs = makeVfs({
      'Route/Map.txt': [
        'BveTs Map 2.02',
        '$p = "dir\\\\";',
        '200;',
        'Curve.Begin(500);',
      ].join('\n'),
    });
    const parsed = await parseRouteMapFromVfs(vfs, 'Route/Map.txt');
    expect(parsed.curves).toHaveLength(1);
    expect(parsed.curves[0]?.distance).toBe(200);
  });

  it('H-9: auditVfs reflects implemented binary .x and Structure.PutBetween capabilities', async () => {
    const binX = new TextEncoder().encode('xof 0303bin 0032');
    const vfs = makeVfs({
      'Scenario.txt': [
        'BveTs Scenario 2.00',
        'Title = BinTest',
        'Route = Route/Map.txt',
      ].join('\n'),
      'Route/Map.txt': [
        'BveTs Map 2.02',
        "Structure.Load('Structures.txt');",
        "0; Structure['box'].PutBetween('0', '1', 0);",
      ].join('\n'),
      'Route/Structures.txt': [
        'BveTs Structure List 2.00',
        'box, box.x',
      ].join('\n'),
      'Route/box.x': binX,
    });
    const report = await auditVfs(vfs);
    expect(report.readinessTier).toBe('ready_for_ms1');
    const binWarn = report.warnings.find((w) => w.category === 'model' && w.message.includes('バイナリ'));
    expect(binWarn?.severity).toBe('info');
    const pbWarn = report.warnings.find((w) => w.message.includes('PutBetween'));
    expect(pbWarn?.message).toContain('対応済み');
  });

  it('H-10 & H-11: parsePanelText returns null for invalid TransparentColor and strips header comments', () => {
    const panelTxt = [
      'BveTs Instrument Panel 2.01',
      '[This] ; base section comment',
      'Resolution = 1024',
      'TransparentColor = none',
      '[Needle] ; speedometer comment',
      'Subject = kmph',
      'Location = 200, 300',
      'TransparentColor = #00F',
      '[PilotLamp] # lamp comment',
      'Subject = ats0',
      'Location = 100, 100',
      'TransparentColor = #0000FF',
    ].join('\n');

    const parsed = parsePanelText(panelTxt, 'Vehicle/Panel.txt');
    expect(parsed.base.transparentColor).toBeNull();
    expect(parsed.elements).toHaveLength(2);
    const needle = parsed.elements.find((e) => e.kind === 'needle');
    expect(needle).toBeDefined();
    expect(needle?.kind === 'needle' ? needle.transparentColor : 'bad').toBeNull();
    const lamp = parsed.elements.find((e) => e.kind === 'pilot_lamp');
    expect(lamp?.kind === 'pilot_lamp' ? lamp.transparentColor : null).toBe('#0000FF');
  });

  it('H-12: AiTrainManager sanitizes infinite stopDurationSec and despawns dwelling oncoming trains', () => {
    const mgr = new AiTrainManager([
      {
        key: 'oncoming1',
        filePath: 'Route/Train1.txt',
        trackKey: '1',
        direction: -1,
        enableTimeSec: 0,
        cars: [{ structureKey: 'car', distance: 0, z: 0, span: 20 }],
        stops: [
          { distance: 100, stopDurationSec: Number.POSITIVE_INFINITY, maxSpeedKmh: 60, accelKmhPerSec: 3, decelKmhPerSec: 3 },
        ],
      },
    ]);
    // Activate at playerDistance = 100 -> finite dwell starts or immediately runs
    const active1 = mgr.step(0.1, 100, 10);
    expect(active1.length).toBeGreaterThan(0);

    // Move player far past oncoming train (even while dwelling): must despawn
    const activeAfterPass = mgr.step(0.1, 600, 11);
    expect(activeAfterPass).toHaveLength(0);
  });

  it('H-13: AudioBufferLruCache isolates identical paths across different VFS instances and guards clear()', async () => {
    const cache = new AudioBufferLruCache();
    const vfsA = makeVfs({ 'Vehicle/horn.wav': new Uint8Array([1, 2, 3, 4]) }, 'vfsA');
    const vfsB = makeVfs({ 'Vehicle/horn.wav': new Uint8Array([5, 6, 7, 8]) }, 'vfsB');

    let decodeCount = 0;
    const fakeCtx = {
      decodeAudioData: vi.fn(async (ab: ArrayBuffer) => {
        decodeCount += 1;
        const firstByte = new Uint8Array(ab)[0] ?? 0;
        return { length: firstByte * 100, numberOfChannels: 1, duration: firstByte } as unknown as AudioBuffer;
      }),
    } as unknown as AudioContext;

    const bufA = await cache.getOrLoad(fakeCtx, vfsA, 'Vehicle/horn.wav');
    const bufB = await cache.getOrLoad(fakeCtx, vfsB, 'Vehicle/horn.wav');
    expect(bufA?.duration).toBe(1);
    expect(bufB?.duration).toBe(5);
    expect(decodeCount).toBe(2);

    // Verify clear() invalidates an in-flight decode so it does not repopulate the cleared cache
    let resolvePending!: (buf: AudioBuffer) => void;
    const slowCtx = {
      decodeAudioData: vi.fn(
        () =>
          new Promise<AudioBuffer>((resolve) => {
            resolvePending = resolve;
          }),
      ),
    } as unknown as AudioContext;

    cache.clear();
    const inflightPromise = cache.getOrLoad(slowCtx, vfsA, 'Vehicle/horn.wav');
    await new Promise((r) => setTimeout(r, 5));
    cache.clear();
    resolvePending({ length: 100, numberOfChannels: 1, duration: 1 } as unknown as AudioBuffer);
    await inflightPromise;
    expect(cache.getStats().entries).toBe(0);
  });

  it('H-14, H-15, H-16: TrainAudioEngine handles rapid ATS loop restart, [Others]/[AirSpring], and compressor attack cancellation', async () => {
    const vfs = makeVfs({
      'Vehicle/ats0.wav': new Uint8Array([1]),
      'Vehicle/noise.wav': new Uint8Array([2]),
      'Vehicle/shoe.wav': new Uint8Array([3]),
      'Vehicle/airhigh.wav': new Uint8Array([4]),
      'Vehicle/cp_atk.wav': new Uint8Array([5]),
      'Vehicle/cp_loop.wav': new Uint8Array([6]),
      'Vehicle/cp_rel.wav': new Uint8Array([7]),
    });

    const soundCfg = parseVehicleSoundText(
      [
        'BveTs Vehicle Sound 3.00',
        '[Ats]',
        '0 = ats0.wav',
        '[Others]',
        'Noise = noise.wav',
        'Shoe = shoe.wav',
        '[AirSpring]',
        'Air High = airhigh.wav',
        '[Compressor]',
        'Attack = cp_atk.wav',
        'Loop = cp_loop.wav',
        'Release = cp_rel.wav',
      ].join('\n'),
      'Vehicle/Sound.txt',
    );

    const startedSources: Array<{ startAt: number | undefined; loop: boolean; stopped: boolean }> = [];
    const createSource = () => {
      const rec = { startAt: undefined as number | undefined, loop: false, stopped: false };
      startedSources.push(rec);
      return {
        buffer: null,
        set loop(v: boolean) { rec.loop = v; },
        get loop() { return rec.loop; },
        playbackRate: { setTargetAtTime: vi.fn() },
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn((when?: number) => { rec.startAt = when; }),
        stop: vi.fn(() => { rec.stopped = true; }),
        onended: null as null | (() => void),
      };
    };

    const fakeCtx = {
      state: 'running',
      currentTime: 10.0,
      destination: {},
      createGain: vi.fn(() => ({
        gain: { value: 1, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), setTargetAtTime: vi.fn() },
        connect: vi.fn(),
        disconnect: vi.fn(),
      })),
      createBufferSource: vi.fn(createSource),
      decodeAudioData: vi.fn(async () => ({ length: 44100, numberOfChannels: 1, duration: 1.0 }) as unknown as AudioBuffer),
      close: vi.fn(),
    } as unknown as AudioContext;

    const engine = new TrainAudioEngine();
    (engine as unknown as { ctx: AudioContext; masterGain: GainNode }).ctx = fakeCtx;
    (engine as unknown as { masterGain: GainNode }).masterGain = fakeCtx.createGain();

    const spec: LoadedVehicleSpec = {
      vehiclePath: 'Vehicle/Vehicle.txt',
      parameters: createDefaultVehicleParameters(),
      performance: createDefaultPerformanceTable(),
      panel: null,
      sound: soundCfg,
      motorNoise: null,
      warnings: [],
    };
    engine.setVehicle(vfs, spec);

    // H-14: Rapid PLAYLOOPING -> STOP -> PLAYLOOPING during decode
    const cmdsPlay = new Int32Array(256);
    cmdsPlay[0] = ATS_SOUND_PLAYLOOPING;
    const cmdsStop = new Int32Array(256);
    cmdsStop[0] = ATS_SOUND_STOP;

    engine.updatePluginSounds(cmdsPlay);
    engine.updatePluginSounds(cmdsStop);
    engine.updatePluginSounds(cmdsPlay);
    await new Promise((r) => setTimeout(r, 20));
    expect(startedSources.some((s) => s.loop && !s.stopped)).toBe(true);

    // H-15 & H-16: Drive [Others] noise/shoe, [AirSpring] airHigh, and compressor attack+loop scheduling
    const physicsEngine = new TrainPhysicsEngine(spec);
    const baseTelemetry = {
      ...physicsEngine.getTelemetry(),
      speedMs: 5,
      speedKmh: 18,
      reverser: 1 as const,
      brakeNotch: 3,
      doorsClosed: false,
      bcKpa: 180,
      mrKpa: 650,
    };
    const pose = { s: 0, x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0, curvature: 0, gradientPermille: 0, cant: 0 };

    engine.update({ ...baseTelemetry, compressorRunning: false }, pose, -1);
    engine.update({ ...baseTelemetry, doorsClosed: true, compressorRunning: true, mrKpa: 655 }, pose, -1);
    await new Promise((r) => setTimeout(r, 20));

    // Compressor attack (at t0=10.0) and loop (at t0 + 0.98 = 10.98) should be scheduled with zero decode gap
    const scheduledAttack = startedSources.find((s) => !s.loop && s.startAt === 10.0);
    const scheduledLoop = startedSources.find((s) => s.loop && s.startAt !== undefined && Math.abs(s.startAt - 10.98) < 0.05);
    expect(scheduledAttack).toBeDefined();
    expect(scheduledLoop).toBeDefined();
    expect(scheduledAttack?.stopped).toBe(false);
    expect(scheduledLoop?.stopped).toBe(false);

    // Stopping compressor immediately stops BOTH attack and loop voices and triggers release clip
    const countBeforeStop = startedSources.length;
    engine.update({ ...baseTelemetry, doorsClosed: true, compressorRunning: false, mrKpa: 655 }, pose, -1);
    await new Promise((r) => setTimeout(r, 60));
    expect(scheduledAttack?.stopped).toBe(true);
    expect(scheduledLoop?.stopped).toBe(true);
    expect(startedSources.length).toBeGreaterThan(countBeforeStop);

    engine.dispose();
  });
});
