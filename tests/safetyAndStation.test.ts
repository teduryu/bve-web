import { describe, expect, it } from 'vitest';
import {
  formatSecToBveTime,
  parseBveTimeToSec,
  parseRouteMapFromVfs,
  parseStationListText,
} from '../src/parsers/map/index.ts';
import { evaluatePanelSubject } from '../src/render/cabPanelRenderer.ts';
import {
  ATS_SOUND_PLAY,
  ATS_SOUND_PLAYLOOPING,
  ATS_SOUND_STOP,
  AtsKey,
  SignalManager,
  StandardSafetyPlugin,
  TokyuCsAtcPanelMapper,
  StationController,
  TrainPhysicsEngine,
} from '../src/sim/index.ts';
import { MemoryVfs } from '../src/vfs/index.ts';

function makeVfs(files: Record<string, string>): MemoryVfs {
  return MemoryVfs.fromMap('ms4-test', files);
}

describe('MS4 Map Signals, Stations & PutBetween Parsing', () => {
  it('parses BveTs Station List times, pass flags, and arrival/departure sounds', () => {
    const csv = [
      'BveTs Station List 1.00',
      'sta0,渋谷,12:19:10,12:20:00,40,12:19:10,1,0,0.5,,sby2_exp',
      'sta1,代官山,p,,20,,0,4,0.3,,bell1',
      'sta2,中目黒,,12:23:50,25,12:23:30,0,1,0.5,s_nkm_exp,bell3',
    ].join('\n');

    const map = parseStationListText(csv);
    expect(map.get('sta0')?.departureTimeSec).toBe(12 * 3600 + 20 * 60);
    expect(map.get('sta0')?.departureSoundKey).toBe('sby2_exp');
    expect(map.get('sta1')?.isPass).toBe(true);
    expect(map.get('sta1')?.arrivalTimeSec).toBeNull();
    expect(map.get('sta2')?.arrivalSoundKey).toBe('s_nkm_exp');
    expect(formatSecToBveTime(parseBveTimeToSec('12:23:50')!)).toBe('12:23:50');
  });

  it('parses Signal.SpeedLimit, Section.BeginNew, Beacon.Put, PreTrain.Pass, SpeedLimit, and PutBetween', async () => {
    const vfs = makeVfs({
      'structures.txt': 'BveTs Structure List 1.00\nFormCR1,form.x\n',
      'stations.txt': 'BveTs Station List 1.00\nsta0,Alpha,12:00:00,12:00:30,20,12:00:00,1,0,0.5,,dep0\n',
      'map.txt': [
        'BveTs Map 2.02',
        'Structure.Load("structures.txt");',
        'Station.Load("stations.txt");',
        'Signal.SpeedLimit(0, 25, 45, 65, 110);',
        '0;',
        'Section.BeginNew(0, 15, 17, 18);',
        'PreTrain.Pass(12:00:00);',
        'Station[sta0].Put(-1, -4, 4);',
        'Structure[FormCR1].PutBetween(0, 2, 0);',
        '250;',
        'SpeedLimit.Begin(60);',
        'Beacon.Put(0, 1, 123);',
        '500;',
        'Section.BeginNew(0, 15, 17, 18);',
        'PreTrain.Pass(12:00:25);',
        'SpeedLimit.End();',
      ].join('\n'),
    });

    const parsed = await parseRouteMapFromVfs(vfs, 'map.txt');
    expect(parsed.signalSpeedLimits.get(0)).toBe(0);
    expect(parsed.signalSpeedLimits.get(2)).toBe(45);
    expect(parsed.sections).toHaveLength(2);
    expect(parsed.beacons).toEqual([{ distance: 250, type: 0, sectionIndex: 1, optional: 123 }]);
    expect(parsed.preTrainPasses).toHaveLength(2);
    expect(parsed.speedLimits).toEqual([
      { distance: 250, limitKmh: 60 },
      { distance: 500, limitKmh: null },
    ]);
    expect(parsed.putBetweenCount).toBe(1);
    expect(parsed.skippedPutBetweenCount).toBe(0);
    expect(parsed.placements[0]?.putBetweenTrackKey2).toBe('2');
    expect(parsed.stationStops[0]?.doorSide).toBe(-1);
    expect(parsed.stationStops[0]?.marginMin).toBe(-4);
    expect(parsed.stationStops[0]?.marginMax).toBe(4);
  });
});

describe('MS4 SignalManager & StandardSafetyPlugin (IPlugin)', () => {
  it('computes block aspects from PreTrain position and fires crossed beacons', () => {
    const mgr = new SignalManager({
      signalSpeedLimits: new Map([[0, 0]]),
      sections: [
        { distance: 0, aspects: [0, 15, 17, 18] },
        { distance: 300, aspects: [0, 15, 17, 18] },
        { distance: 600, aspects: [0, 15, 17, 18] },
      ],
      beacons: [{ distance: 150, type: 0, sectionIndex: 1, optional: 42 }],
      preTrainPasses: [
        { distance: 350, timeSec: 43200 },
        { distance: 650, timeSec: 43230 },
      ],
      speedLimits: [{ distance: 100, limitKmh: 65 }],
    });

    expect(mgr.isAtcRoute()).toBe(true);
    mgr.reset(0);

    // At t=43200, PreTrain is at 350m (sec 1) while own train is at 200m (sec 0) -> gap=1 -> aspect 15
    const step1 = mgr.step(200, 43200);
    expect(step1.currentAspect).toBe(15);
    expect(step1.routeSpeedLimitKmh).toBe(65);
    expect(step1.triggeredBeacons).toHaveLength(1);
    expect(step1.triggeredBeacons[0]?.optional).toBe(42);
  });

  it('enforces ATC overspeed braking, drives ats51/ats108 panel lamps, and triggers ATC ding', () => {
    const plugin = new StandardSafetyPlugin(new TokyuCsAtcPanelMapper());
    plugin.load({ brakeNotches: 7, powerNotches: 4, atsNotch: 1, b67Notch: 5, cars: 8 });
    plugin.setMode('ATC');
    plugin.initialize(0);
    plugin.setSignal(16); // 65 km/h

    const panel = new Int32Array(256);
    const sound = new Int32Array(256);

    plugin.setPower(4);
    plugin.setBrake(0);
    const handles = plugin.elapse(
      {
        location: 100,
        speed: 78, // overspeed vs 65 km/h
        timeMs: 1000,
        bcPressure: 0,
        mrPressure: 780,
        erPressure: 490,
        bpPressure: 490,
        sapPressure: 0,
        current: 200,
      },
      panel,
      sound,
    );

    expect(handles.power).toBe(0);
    expect(handles.brake).toBeGreaterThanOrEqual(4);
    expect(panel[19]).toBe(1); // CS-ATC lamp
    expect(panel[23]).toBe(1); // ATC service brake lamp
    expect(panel[108]).toBe(1); // 65 km/h ATC lamp
    expect(panel[51]).toBe(handles.brake); // B指令針 (ats51)
    expect(sound[2]).toBe(ATS_SOUND_PLAY); // ATC ding

    // Verify CabPanelRenderer evaluatePanelSubject reads ats51 & ats108
    const phys = new TrainPhysicsEngine();
    const tel = phys.step(0.02, 0, 0, { powerNotch: handles.power, brakeNotch: handles.brake, atsPanel: panel });
    expect(evaluatePanelSubject('ats51', tel)).toBe(handles.brake);
    expect(evaluatePanelSubject('ats108', tel)).toBe(1);
  });

  it('handles ATS-SN alarm bell, Space confirm, timeout EB, and Home reset', () => {
    const plugin = new StandardSafetyPlugin();
    plugin.load({ brakeNotches: 7, powerNotches: 4, atsNotch: 1, b67Notch: 5, cars: 8 });
    plugin.setMode('ATS-SN');
    plugin.initialize(0);
    plugin.setBrake(0);

    const panel = new Int32Array(256);
    const sound = new Int32Array(256);
    const baseState = {
      location: 500,
      speed: 40,
      timeMs: 1000,
      bcPressure: 0,
      mrPressure: 780,
      erPressure: 490,
      bpPressure: 490,
      sapPressure: 0,
      current: 0,
    };

    // Pass red approach beacon -> alarm starts
    plugin.setBeaconData({ type: 0, signal: 0, distance: 300, optional: 0 });
    plugin.elapse(baseState, panel, sound);
    expect(sound[0]).toBe(ATS_SOUND_PLAYLOOPING);
    expect(plugin.getHudState().alarmActive).toBe(true);

    // Confirm with AtsKey.S -> alarm stops & chime plays
    plugin.keyDown(AtsKey.S);
    plugin.elapse({ ...baseState, timeMs: 1100 }, panel, sound);
    expect(sound[0]).toBe(ATS_SOUND_STOP);
    expect(sound[1]).toBe(ATS_SOUND_PLAY);
    expect(plugin.getHudState().alarmActive).toBe(false);

    // Immediate stop beacon (type=1, signal=0) -> EB latched until Home (AtsKey.B1)
    plugin.setBeaconData({ type: 1, signal: 0, distance: 0, optional: 0 });
    const ebHandles = plugin.elapse({ ...baseState, timeMs: 1200 }, panel, sound);
    expect(ebHandles.brake).toBe(8);
    expect(plugin.getHudState().intervention).toBe('emergency');

    // A-09: Stop train & apply brake >= atsNotch before Home (AtsKey.B1) reset
    plugin.elapse({ ...baseState, speed: 0, timeMs: 1250 }, panel, sound);
    plugin.setBrake(1);
    plugin.keyDown(AtsKey.B1);
    plugin.setBrake(0);
    const resetHandles = plugin.elapse({ ...baseState, speed: 0, timeMs: 1300 }, panel, sound);
    expect(resetHandles.brake).toBe(0);
    expect(plugin.getHudState().intervention).toBe('none');
  });
});

describe('MS4 StationController (Timetable & Stop Accuracy)', () => {
  it('evaluates approach, in-margin stop, auto-door boarding, departure melody, and overrun', () => {
    const ctrl = new StationController([
      {
        distance: 500,
        stationKey: 'sta0',
        name: '中目黒',
        doorSide: -1,
        marginMin: -4,
        marginMax: 4,
        isPass: false,
        arrivalTimeSec: 12 * 3600 + 20,
        departureTimeSec: 12 * 3600 + 25,
        stoppageTimeSec: 5,
        defaultTimeSec: 12 * 3600,
        arrivalSoundKey: 'arr_chime',
        departureSoundKey: 'dep_bell',
      },
    ]);

    // Approaching at 440m (60m left) -> triggers arrival sound & approaching phase
    const a1 = ctrl.step(0.1, 440, 35, true);
    expect(a1.playRouteSoundKey).toBe('arr_chime');
    expect(ctrl.getHudSnapshot(440).phase).toBe('approaching');

    // Stop cleanly at 500.5m -> boarding phase + open doors
    const a2 = ctrl.step(0.1, 500.5, 0, true);
    expect(a2.requestDoorsOpen).toBe(true);
    const snap = ctrl.getHudSnapshot(500.5);
    expect(snap.phase).toBe('boarding');
    expect(snap.lastStopRecord?.offsetM).toBeCloseTo(0.5, 2);
    expect(snap.lastStopRecord?.overrun).toBe(false);

    // Advance 26 seconds -> departure melody & close doors
    let sawDepSound = false;
    let sawDoorClose = false;
    for (let i = 0; i < 300; i++) {
      const act = ctrl.step(0.1, 500.5, 0, false);
      if (act.playRouteSoundKey === 'dep_bell') sawDepSound = true;
      if (act.requestDoorsClose) sawDoorClose = true;
    }
    expect(sawDepSound).toBe(true);
    expect(sawDoorClose).toBe(true);
    expect(ctrl.getHudSnapshot(500.5).phase).toBe('ready_to_depart');
  });
});
