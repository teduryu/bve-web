import { describe, expect, it, vi } from 'vitest';
import { parseRouteMapFromVfs } from '../src/parsers/map/index.ts';
import { classifyTextureAlpha } from '../src/render/textureLoader.ts';
import { computePanelLayout, CabPanelRenderer } from '../src/render/cabPanelRenderer.ts';
import { parsePanelText } from '../src/parsers/vehicle/index.ts';
import { StandardSafetyPlugin } from '../src/sim/safety/standardPlugin.ts';
import { mapKeyboardEventToBveAction } from '../src/sim/safety/inputMapper.ts';
import {
  detectSafetyPanelMapper,
  GenericSafetyPanelMapper,
  TokyuCsAtcPanelMapper,
} from '../src/sim/safety/panelMappers.ts';
import { StationController, signedTimeDiffSec } from '../src/sim/stationController.ts';
import { AiTrainManager } from '../src/sim/aiTrainManager.ts';
import { TrainAudioEngine } from '../src/audio/trainAudioEngine.ts';
import { MemoryVfs } from '../src/vfs/index.ts';
import type { PanelBaseConfig } from '../src/parsers/vehicle/types.ts';

function makeVfs(entries: Record<string, string | Uint8Array>, label = 'r2-p1'): MemoryVfs {
  return MemoryVfs.fromMap(label, entries);
}

describe('PR #25: Round-2 Audit Phase 1 (R2-H01..H13, R2-M25, R2-M34)', () => {
  it('R2-H01: caps acyclic diamond include blowup cleanly with warning', async () => {
    const files: Record<string, string> = {};
    // 18-level binary diamond DAG would be 2^18 = 262,144 calls without MAX_INCLUDE_CALLS
    for (let i = 0; i < 18; i++) {
      files[`d${i}.txt`] = `Bvets Map 2.02\ninclude 'd${i + 1}.txt';\ninclude 'd${i + 1}.txt';\n`;
    }
    files['d18.txt'] = 'Bvets Map 2.02\n0;\n';
    const vfs = makeVfs(files);
    const map = await parseRouteMapFromVfs(vfs, 'd0.txt');
    expect(map.warnings.some((w) => w.includes('limit'))).toBe(true);
  });

  it('R2-H03: classifies large anti-aliased cutout textures as cutout via proportional threshold', () => {
    // 100x100 = 10,000 pixels: 12 semi-transparent edge pixels (0.12% < 2%) + transparent cutout pixels -> 'cutout'
    const rgba = new Uint8ClampedArray(10000 * 4);
    for (let i = 0; i < 10000; i++) {
      rgba[i * 4 + 3] = i < 5000 ? 255 : 0;
    }
    for (let i = 0; i < 12; i++) {
      rgba[i * 4 + 3] = 128;
    }
    expect(classifyTextureAlpha(rgba)).toBe('cutout');

    // 500 semi-transparent pixels (5% >= 2%) -> 'blend'
    for (let i = 0; i < 500; i++) {
      rgba[i * 4 + 3] = 128;
    }
    expect(classifyTextureAlpha(rgba)).toBe('blend');
  });

  it('R2-H04: computePanelLayout clamps offset using effRight/effBottom when Resolution != 1024', () => {
    const base: PanelBaseConfig = {
      resolution: 1920,
      left: 0,
      top: 0,
      right: 1024,
      bottom: 768,
      daytimeImage: null,
      nighttimeImage: null,
      transparentColor: null,
      centerX: 960,
      centerY: 720,
      originX: 960,
      originY: 480,
      perspective: 1,
    };
    const layout = computePanelLayout(base, 1280, 720);
    // With effRight=1920, effBottom=1440, scale=1280/1920=0.6667, minOffsetX=1280-1920*scale=0
    expect(layout.offsetX).toBeCloseTo(0, 5);
    expect(layout.offsetY).toBeLessThanOrEqual(0);
  });

  it('R2-H05: CabPanelRenderer.loadPanel ignores stale async loads on rapid vehicle switch', async () => {
    const mockCtx = {
      clearRect: vi.fn(),
    } as unknown as CanvasRenderingContext2D;
    const mockCanvas = {
      width: 100,
      height: 100,
      style: { display: 'block' },
      getContext: () => mockCtx,
    } as unknown as HTMLCanvasElement;

    const renderer = new CabPanelRenderer(mockCanvas);
    let resolveSlow!: (v: CanvasImageSource | null) => void;
    const slowPromise = new Promise<CanvasImageSource | null>((r) => {
      resolveSlow = r;
    });
    const fakeImg = { width: 10, height: 10 } as unknown as CanvasImageSource;
    const spy = vi
      .spyOn(renderer as unknown as { loadImageFromVfs: () => Promise<CanvasImageSource | null> }, 'loadImageFromVfs')
      .mockReturnValueOnce(slowPromise);

    const panelA = parsePanelText(
      'BveTs Instrument Panel 2.01\n[This]\nDaytimeImage = old.png\n',
      'a/panel.txt',
    );
    const vfs = makeVfs({ 'a/old.png': new Uint8Array([1, 2, 3]) });

    const p1 = renderer.loadPanel(vfs, panelA);
    // Switch to null before panelA image finishes decoding
    await renderer.loadPanel(vfs, null);
    resolveSlow(fakeImg);
    await p1;

    const imagesMap = (renderer as unknown as { images: Map<string, CanvasImageSource | null> }).images;
    expect(imagesMap.size).toBe(0);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('R2-H06/R2-H07/R2-H08/R2-M25: ATS-P Type 3 preservation, ATC 0 EB at <=1km/h, modifier keyup, single-marker mapper', () => {
    // R2-H06: ATS-P Type 3 stop target is NOT cleared by intermediate setSignal(> 0)
    const plugin = new StandardSafetyPlugin();
    plugin.setMode('ATS-P');
    plugin.load({ brakeNotches: 7, powerNotches: 4, atsNotch: 1, b67Notch: 6, cars: 4 });
    plugin.initialize(0);
    plugin.setSignal(4); // Currently in G block
    plugin.setBeaconData({ type: 3, signal: 0, distance: 100, optional: 0 });
    // Cross into intermediate Y block (signal 2 > 0): stop target ahead must remain armed
    plugin.setSignal(2);
    const outP = plugin.elapse(
      {
        location: 95,
        speed: 40,
        timeMs: 1000,
        bcPressure: 0,
        mrPressure: 800,
        erPressure: 490,
        bpPressure: 490,
        sapPressure: 0,
        current: 0,
      },
      new Int32Array(256),
      new Int32Array(256),
    );
    expect(outP.brake).toBe(7);
    expect(outP.power).toBe(0);

    // R2-H07: ATC stop aspect (0 / 10) enforces EB and cuts power even at <= 1.0 km/h and from rest
    const atc = new StandardSafetyPlugin();
    atc.setMode('ATC');
    atc.load({ brakeNotches: 7, powerNotches: 4, atsNotch: 1, b67Notch: 6, cars: 4 });
    atc.initialize(0);
    atc.setSignal(10); // CS-ATC stop aspect -> 0 km/h
    atc.setPower(4);
    const atRest = atc.elapse(
      {
        location: 10,
        speed: 0.0,
        timeMs: 1000,
        bcPressure: 0,
        mrPressure: 800,
        erPressure: 490,
        bpPressure: 490,
        sapPressure: 0,
        current: 0,
      },
      new Int32Array(256),
      new Int32Array(256),
    );
    expect(atRest.power).toBe(0);
    expect(atRest.brake).toBe(8);

    const crawling = atc.elapse(
      {
        location: 10.5,
        speed: 0.8,
        timeMs: 1100,
        bcPressure: 0,
        mrPressure: 800,
        erPressure: 490,
        bpPressure: 490,
        sapPressure: 0,
        current: 0,
      },
      new Int32Array(256),
      new Int32Array(256),
    );
    expect(crawling.power).toBe(0);
    expect(crawling.brake).toBe(8);

    // R2-H08: keyup mapping with ignoreModifiers=false succeeds when Ctrl is held
    expect(mapKeyboardEventToBveAction({ key: ' ', code: 'Space', ctrlKey: true }, true)).toBeNull();
    expect(mapKeyboardEventToBveAction({ key: ' ', code: 'Space', ctrlKey: true }, false)).toEqual({
      kind: 'ats_key',
      key: 0,
    });

    // R2-M25: lone ats101 does NOT false-positive as TokyuCsAtcPanelMapper
    const loneAts101 = parsePanelText(
      'BveTs Instrument Panel 2.01\n[PilotLamp]\nSubject = ats101\nLocation = 0, 0\n',
      'p.txt',
    );
    expect(detectSafetyPanelMapper(loneAts101)).toBeInstanceOf(GenericSafetyPanelMapper);
    const twoTokyu = parsePanelText(
      'BveTs Instrument Panel 2.01\n[PilotLamp]\nSubject = ats101\nLocation = 0, 0\n[PilotLamp]\nSubject = ats51\nLocation = 10, 0\n',
      'p2.txt',
    );
    expect(detectSafetyPanelMapper(twoTokyu)).toBeInstanceOf(TokyuCsAtcPanelMapper);
  });

  it('R2-H09/R2-H10/R2-H11/R2-M34: midnight wrap-around, AI despawn > spawn radius, pass-through maxSpeed=0, ready_to_depart clear', () => {
    expect(signedTimeDiffSec(120, 86280)).toBe(240); // 00:02:00 - 23:58:00 = +4 min
    expect(signedTimeDiffSec(86410, 150)).toBe(-140); // 00:00:10 vs 00:02:30 = -140s

    // R2-H09: Midnight schedule hold & arrival delta
    const sc = new StationController([
      {
        stationKey: 's1',
        name: 'Start',
        distance: 0,
        defaultTimeSec: 23 * 3600 + 58 * 60, // 23:58:00
        arrivalTimeSec: null,
        departureTimeSec: 23 * 3600 + 58 * 60 + 30,
        doorSide: -1,
        marginMin: -5,
        marginMax: 5,
        isPass: false,
        stoppageTimeSec: 5,
        alightingTimeSec: 0,
        doorReopenProb: 0,
        stuckInDoorProb: 0,
        arrivalSoundKey: null,
        departureSoundKey: null,
      },
      {
        stationKey: 's2',
        name: 'Midnight',
        distance: 500,
        defaultTimeSec: null,
        arrivalTimeSec: 2 * 60, // 00:02:00
        departureTimeSec: 2 * 60 + 30, // 00:02:30
        doorSide: -1,
        marginMin: -5,
        marginMax: 5,
        isPass: false,
        stoppageTimeSec: 5,
        alightingTimeSec: 0,
        doorReopenProb: 0,
        stuckInDoorProb: 0,
        arrivalSoundKey: null,
        departureSoundKey: 'dep',
      },
    ]);
    // Advance past s1 to s2 around 00:00:10 (simTimeSec = 86410 -> 130s after 23:58:00)
    for (let i = 0; i < 1300; i++) {
      sc.step(0.1, i < 100 ? 0 : 400, i < 100 ? 0 : 40, true);
    }
    // Arrive at s2 at 00:00:10 (110s early for 00:02:00)
    sc.step(0.1, 500, 0, true);
    const hud = sc.getHudSnapshot(500);
    expect(hud.phase).toBe('boarding');
    expect(hud.lastStopRecord?.arrivalDeltaSec).toBeLessThan(0);
    expect(Math.abs(hud.lastStopRecord!.arrivalDeltaSec!)).toBeLessThan(300);
    expect(hud.dwellRemainingSec).toBeGreaterThan(100);

    // R2-M34: ready_to_depart advances when clearing station > 60m even if doorsClosed is false
    const sc2 = new StationController([
      {
        stationKey: 's1',
        name: 'A',
        distance: 0,
        defaultTimeSec: 36000,
        arrivalTimeSec: 36000,
        departureTimeSec: 36000,
        doorSide: -1,
        marginMin: -5,
        marginMax: 5,
        isPass: false,
        stoppageTimeSec: 0,
        alightingTimeSec: 0,
        doorReopenProb: 0,
        stuckInDoorProb: 0,
        arrivalSoundKey: null,
        departureSoundKey: null,
      },
      {
        stationKey: 's2',
        name: 'B',
        distance: 500,
        defaultTimeSec: null,
        arrivalTimeSec: null,
        departureTimeSec: null,
        doorSide: -1,
        marginMin: -5,
        marginMax: 5,
        isPass: false,
        stoppageTimeSec: 10,
        alightingTimeSec: 0,
        doorReopenProb: 0,
        stuckInDoorProb: 0,
        arrivalSoundKey: null,
        departureSoundKey: null,
      },
    ]);
    sc2.step(0.1, 0, 0, true); // boarding
    sc2.step(0.1, 0, 0, false); // ready_to_depart
    expect(sc2.getHudSnapshot(0).phase).toBe('ready_to_depart');
    sc2.step(0.1, 70, 20, false); // cleared station > 60m even with doorsClosed=false
    expect(sc2.getHudSnapshot(70).currentStopIndex).toBe(1);

    // R2-H09 (AI) + R2-H10: midnight AI waits until 00:05:00; proximity AI at 1950m does NOT immediately despawn
    const ai = new AiTrainManager([
      {
        key: 'midnight_ai',
        filePath: 'm.txt',
        enableTimeSec: 300, // 00:05:00
        trackKey: '1',
        direction: 1,
        cars: [{ distance: 0, z: 0, span: 20, structureKey: 'c' }],
        stops: [{ distance: 100, stopDurationSec: 0, maxSpeedKmh: 60, accelKmhPerSec: 3, decelKmhPerSec: 3 }],
        sounds3D: [],
      },
      {
        key: 'fwd_prox',
        filePath: 'f.txt',
        enableTimeSec: null,
        trackKey: '1',
        direction: 1,
        cars: [{ distance: 0, z: 0, span: 20, structureKey: 'c' }],
        stops: [{ distance: 1950, stopDurationSec: 0, maxSpeedKmh: 60, accelKmhPerSec: 3, decelKmhPerSec: 3 }],
        sounds3D: [],
      },
    ]);
    // At 23:58:00 (86280), midnight_ai (00:05:00) must NOT activate
    const vis1 = ai.step(0.1, 0, 86280, 200, 2500);
    expect(vis1.some((c) => c.trainKey === 'midnight_ai')).toBe(false);
    // fwd_prox at 1950m activates and stays alive (not despawned on activation frame)
    expect(vis1.some((c) => c.trainKey === 'fwd_prox')).toBe(true);

    // R2-H11: pass-through waypoint with maxSpeedKmh = 0 does not deadlock
    const aiPass0 = new AiTrainManager([
      {
        key: 'pass0',
        filePath: 'p0.txt',
        enableTimeSec: 0,
        trackKey: '1',
        direction: 1,
        cars: [{ distance: 0, z: 0, span: 20, structureKey: 'c' }],
        stops: [
          { distance: 0, stopDurationSec: 0, maxSpeedKmh: 60, accelKmhPerSec: 4, decelKmhPerSec: 4 },
          { distance: 80, stopDurationSec: 0, maxSpeedKmh: 0, accelKmhPerSec: 4, decelKmhPerSec: 4 },
        ],
        sounds3D: [],
      },
    ]);
    for (let i = 0; i < 200; i++) {
      aiPass0.step(0.1, 80, 10, 500, 500);
    }
    const visPass0 = aiPass0.step(0.1, 80, 30, 500, 500);
    expect(visPass0[0]!.distanceM).toBeGreaterThanOrEqual(80);
  });

  it('R2-H12/R2-H13: horn decodes attack+loop concurrently and dispose clears timers without playing release', async () => {
    const engine = new TrainAudioEngine();
    const started: Array<{ startTime: number | undefined; loop: boolean; stopped: boolean }> = [];
    const loadOrder: string[] = [];

    const mockCtx = {
      state: 'running',
      currentTime: 10,
      createBufferSource: () => {
        const rec = { startTime: undefined as number | undefined, loop: false, stopped: false };
        return {
          buffer: null,
          get loop() {
            return rec.loop;
          },
          set loop(v: boolean) {
            rec.loop = v;
          },
          onended: null as (() => void) | null,
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: (when?: number) => {
            rec.startTime = when;
            started.push(rec);
          },
          stop: () => {
            rec.stopped = true;
          },
        };
      },
      createGain: () => ({
        gain: {
          value: 1,
          setValueAtTime: vi.fn(),
          linearRampToValueAtTime: vi.fn(),
          setTargetAtTime: vi.fn(),
          cancelScheduledValues: vi.fn(),
        },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }),
      close: vi.fn(),
    } as unknown as AudioContext;

    (engine as unknown as { ctx: AudioContext }).ctx = mockCtx;
    (engine as unknown as { masterGain: GainNode }).masterGain = mockCtx.createGain();
    const vfs = makeVfs({
      'atk.wav': new Uint8Array([1]),
      'loop.wav': new Uint8Array([2]),
      'rel.wav': new Uint8Array([3]),
    });
    engine.setVehicle(vfs, ({
      parameters: { maxBcPressurePa: 380000 },
      sound: {
        horn: { primary: 'atk.wav', primaryLoop: 'loop.wav', primaryRelease: 'rel.wav' },
        motor: new Map(),
        run: new Map(),
        flange: new Map(),
        motorNoise: { power: { pitch: [], volume: [] }, brake: { pitch: [], volume: [] } },
        ats: new Map(),
        brake: {},
        compressor: {},
        door: {},
        joint: new Map(),
        switch: {},
        reverser: {},
        masterController: {},
        brakeHandle: {},
        others: {},
      },
    } as unknown as Parameters<TrainAudioEngine['setVehicle']>[1]));

    vi.spyOn(
      (engine as unknown as { cache: { getOrLoad: (...args: unknown[]) => Promise<AudioBuffer | null> } }).cache,
      'getOrLoad',
    ).mockImplementation(async (_ctx, _vfs, path) => {
      loadOrder.push(String(path));
      return { duration: 0.5 } as unknown as AudioBuffer;
    });

    engine.startHorn('primary');
    await Promise.resolve();
    await Promise.resolve();

    // Both attack and loop started cleanly from t0=10 and t0+0.485
    expect(loadOrder).toEqual(['atk.wav', 'loop.wav']);
    expect(started).toHaveLength(2);
    expect(started[0]!.startTime).toBeCloseTo(10, 5);
    expect(started[1]!.startTime).toBeCloseTo(10.485, 5);

    // dispose() stops voices immediately, leaves 0 fadeOutTimers, and does NOT load/play rel.wav
    engine.dispose();
    expect(started[0]!.stopped).toBe(true);
    expect(started[1]!.stopped).toBe(true);
    expect(loadOrder).not.toContain('rel.wav');
    const timers = (engine as unknown as { fadeOutTimers: Set<unknown> }).fadeOutTimers;
    expect(timers.size).toBe(0);
  });
});
