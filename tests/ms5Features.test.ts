import { deflateSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseDirectX } from '../src/parsers/directx/index.ts';
import { parseAiTrainFileText, parseRouteMapFromVfs } from '../src/parsers/map/index.ts';
import { AiTrainManager, StandardSafetyPlugin, WsSafetyPlugin } from '../src/sim/index.ts';
import { MemoryVfs } from '../src/vfs/index.ts';

function buildSyntheticBinaryX(bodyOnly = false): Uint8Array {
  const parts: number[] = [];
  const pushU16 = (v: number) => {
    parts.push(v & 0xff, (v >> 8) & 0xff);
  };
  const pushU32 = (v: number) => {
    parts.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff);
  };
  const pushF32 = (v: number) => {
    const buf = new ArrayBuffer(4);
    new DataView(buf).setFloat32(0, v, true);
    const u8 = new Uint8Array(buf);
    parts.push(u8[0]!, u8[1]!, u8[2]!, u8[3]!);
  };
  const pushName = (s: string) => {
    pushU16(1); // TOKEN_NAME
    pushU32(s.length);
    for (let i = 0; i < s.length; i++) parts.push(s.charCodeAt(i));
  };
  const pushString = (s: string) => {
    pushU16(2); // TOKEN_STRING
    pushU32(s.length);
    for (let i = 0; i < s.length; i++) parts.push(s.charCodeAt(i));
    pushU16(20); // TOKEN_SEMICOLON
  };

  if (!bodyOnly) {
    const hdr = 'xof 0303bin 0032';
    for (let i = 0; i < hdr.length; i++) parts.push(hdr.charCodeAt(i));
  }

  // Mesh Tri { 3; 0,0,0; 1,0,0; 0,1,0; 1; 3; 0,1,2; MeshMaterialList { 1; 1; 0; Material Mat0 { 1,0,0,1; 10; 0,0,0; 0,0,0; TextureFilename { "tri.png"; } } } }
  pushName('Mesh');
  pushName('Tri');
  pushU16(10); // {
  pushU16(6); // TOKEN_INTEGER_LIST (1 int: vertex count = 3)
  pushU32(1);
  pushU32(3);
  pushU16(7); // TOKEN_FLOAT_LIST (9 floats: 3 vertices)
  pushU32(9);
  for (const f of [0, 0, 0, 1, 0, 0, 0, 1, 0]) pushF32(f);
  pushU16(6); // TOKEN_INTEGER_LIST (1 face: count=1, nVerts=3, idx=0,1,2)
  pushU32(5);
  for (const iv of [1, 3, 0, 1, 2]) pushU32(iv);

  pushName('MeshMaterialList');
  pushU16(10); // {
  pushU16(6);
  pushU32(3);
  for (const iv of [1, 1, 0]) pushU32(iv);
  pushName('Material');
  pushName('Mat0');
  pushU16(10); // {
  pushU16(7);
  pushU32(11);
  for (const f of [1, 0, 0, 1, 10, 0, 0, 0, 0, 0, 0]) pushF32(f);
  pushName('TextureFilename');
  pushU16(10); // {
  pushString('tri.png');
  pushU16(11); // } TextureFilename
  pushU16(11); // } Material
  pushU16(11); // } MeshMaterialList
  pushU16(11); // } Mesh

  return new Uint8Array(parts);
}

function wrapMszip(format4: 'tzip' | 'bzip', rawBody: Uint8Array): Uint8Array {
  const deflated = deflateSync(rawBody);
  const compLen = deflated.length + 2; // includes 'CK'
  const out = new Uint8Array(16 + 4 + 4 + 2 + deflated.length);
  const hdr = `xof 0303${format4}0032`;
  for (let i = 0; i < 16; i++) out[i] = hdr.charCodeAt(i);
  const view = new DataView(out.buffer);
  view.setUint32(16, rawBody.length, true); // 4-byte total uncompressed size
  view.setUint16(20, rawBody.length, true); // block uncompressed size
  view.setUint16(22, compLen, true); // block compressed size incl. CK
  out[24] = 0x43; // 'C'
  out[25] = 0x4b; // 'K'
  out.set(deflated, 26);
  return out;
}

describe('MS5 DirectX Binary & MSZIP (.x) Parser', () => {
  it('parses bin 0032 DirectX .x mesh with material and TextureFilename', () => {
    const binX = buildSyntheticBinaryX(false);
    const ir = parseDirectX(binX);
    expect(ir.meshes).toHaveLength(1);
    const m = ir.meshes[0]!;
    expect(m.name).toBe('Tri');
    expect(m.vertices).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    expect(m.faces).toEqual([[0, 1, 2]]);
    expect(m.materials[0]?.textureFilename).toBe('tri.png');
  });

  it('decompresses and parses tzip and bzip MSZIP DirectX .x files', () => {
    const txtBody = new TextEncoder().encode(
      'Mesh Box { 3; 0;0;0;, 2;0;0;, 0;2;0;; 1; 3;0,1,2;; }',
    );
    const tzipBytes = wrapMszip('tzip', txtBody);
    const tzipIr = parseDirectX(tzipBytes);
    expect(tzipIr.meshes).toHaveLength(1);
    expect(tzipIr.meshes[0]?.vertices).toEqual([0, 0, 0, 2, 0, 0, 0, 2, 0]);

    const binBody = buildSyntheticBinaryX(true);
    const bzipBytes = wrapMszip('bzip', binBody);
    const bzipIr = parseDirectX(bzipBytes);
    expect(bzipIr.meshes).toHaveLength(1);
    expect(bzipIr.meshes[0]?.materials[0]?.textureFilename).toBe('tri.png');
  });
});

describe('MS5 AI Trains (Train[]), 3D Signals & WS Bridge', () => {
  it('parses bvets train file, Train.Add/SetTrack/Stop, and Signal.Load/Put', async () => {
    const trainTxt = [
      'bvets train 0.01',
      '[structure]',
      'key=CarFront',
      'distance=-10',
      'z=20',
      'span=20',
      '[structure]',
      'key=CarRear',
      'distance=-30',
      'z=20',
      'span=20',
    ].join('\n');

    expect(parseAiTrainFileText(trainTxt)).toHaveLength(2);

    const vfs = MemoryVfs.fromMap('ms5-map', {
      'structures.txt': 'BveTs Structure List 1.00\nCarFront,cf.x\nCarRear,cr.x\nSigR,sr.x\nSigG,sg.x\n',
      'signals.txt': 'BveTs Signal Aspects List 1.00\nsig3,SigR,SigG\n',
      'ai.txt': trainTxt,
      'map.txt': [
        'BveTs Map 1.00',
        'Structure.Load(structures.txt);',
        'Signal.Load(signals.txt);',
        '0;',
        'Train.Add(exp1, ai.txt);',
        'Train[exp1].SetTrack(1, -1);',
        'Signal[sig3].Put(0, 0, 2.5, 0, 0, 0, 0, 0, 0, 0);',
        '600;',
        'Train[exp1].Stop(2.5, 0, 3.3, 60);',
      ].join('\n'),
    });

    const parsed = await parseRouteMapFromVfs(vfs, 'map.txt');
    expect(parsed.aiTrains).toHaveLength(1);
    expect(parsed.aiTrains[0]?.cars).toHaveLength(2);
    expect(parsed.aiTrains[0]?.direction).toBe(-1);
    expect(parsed.signalDefinitions.get('sig3')?.aspectStructureKeys.get(0)).toBe('sigr');
    expect(parsed.signalPlacements).toHaveLength(1);
  });

  it('activates and moves oncoming articulated AI trains toward the player', () => {
    const mgr = new AiTrainManager([
      {
        key: 'oncoming1',
        filePath: 'ai.txt',
        trackKey: '1',
        direction: -1,
        enableTimeSec: null,
        cars: [
          { structureKey: 'car1', distance: -10, z: 20, span: 20 },
          { structureKey: 'car2', distance: -30, z: 20, span: 20 },
        ],
        stops: [{ distance: 500, decelKmhPerSec: 2.5, stopDurationSec: 0, accelKmhPerSec: 3.3, maxSpeedKmh: 72 }],
      },
    ]);

    const c1 = mgr.step(0.1, 100, 43200);
    expect(c1).toHaveLength(2);
    expect(mgr.getActiveTrainCount()).toBe(1);
    const initialDist = c1[0]!.distanceM;

    const c2 = mgr.step(0.1, 100, 43200.1);
    // Oncoming train moves toward lower distanceM
    expect(c2[0]!.distanceM).toBeLessThan(initialDist);
    // Rear car trails behind head in +distanceM direction for dir = -1
    expect(c2[1]!.distanceM).toBeGreaterThan(c2[0]!.distanceM);
  });

  it('WsSafetyPlugin falls back seamlessly to StandardSafetyPlugin when disconnected', () => {
    const std = new StandardSafetyPlugin();
    std.setMode('ATC');
    const ws = new WsSafetyPlugin(std);
    ws.load({ brakeNotches: 7, powerNotches: 4, atsNotch: 1, b67Notch: 5, cars: 8 });
    ws.setSignal(16); // 65 km/h
    ws.setPower(4);
    ws.setBrake(0);

    const panel = new Int32Array(256);
    const sound = new Int32Array(256);
    const h = ws.elapse(
      {
        location: 0,
        speed: 80,
        timeMs: 1000,
        bcPressure: 0,
        mrPressure: 780,
        erPressure: 490,
        bpPressure: 490,
        sapPressure: 0,
        current: 100,
      },
      panel,
      sound,
    );
    expect(ws.getStatus()).toBe('disconnected');
    expect(h.power).toBe(0);
    expect(h.brake).toBeGreaterThanOrEqual(4);
  });
});
