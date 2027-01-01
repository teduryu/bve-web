import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { parseDirectX, tokenizeDirectXBinary } from '../src/parsers/directx/index.ts';
import {
  CabPanelRenderer,
  VfsTextureLoader,
  buildThreeGroupFromDirectX,
} from '../src/render/index.ts';
import {
  computeTrackRelativeXY,
  deformPutBetweenGeometry,
} from '../src/render/routeTransform.ts';
import { loadBuiltInDemoVfs } from '../src/ui/demoLoader.ts';
import { MemoryVfs } from '../src/vfs/index.ts';

describe('PR #29 — Round-2 Audit Phase 4 (DirectX, 3D Renderer, Cab Panel & UI)', () => {
  it('R2-M10: converts DirectX .x diffuse/specular/emissive colors from sRGB to linear', async () => {
    const xText = `xof 0303txt 0032
Mesh Tri {
  3;
  0.0; 0.0; 0.0;,
  1.0; 0.0; 0.0;,
  0.0; 1.0; 0.0;;
  1;
  3;0,1,2;;
  MeshMaterialList {
    1;
    1;
    0;
    Material Mat0 {
      0.5; 0.5; 0.5; 1.0;;
      16.0;
      0.5; 0.5; 0.5;;
      0.5; 0.5; 0.5;;
    }
  }
}
`;
    const ir = parseDirectX(xText);
    const built = await buildThreeGroupFromDirectX(ir);
    const mesh = built.group.children[0] as THREE.Mesh;
    const mat = mesh.material as THREE.MeshPhongMaterial;

    // sRGB 0.5 -> linear ~0.21404 (not raw 0.5)
    expect(mat.color.r).toBeCloseTo(0.214, 2);
    expect(mat.specular.r).toBeCloseTo(0.214, 2);
    expect(mat.emissive.r).toBeCloseTo(0.214, 2);
    built.dispose();
  });

  it('R2-L11: pre-fetches unique model textures in parallel before material creation', async () => {
    const xText = `xof 0303txt 0032
Mesh MultiMat {
  4;
  0;0;0;, 1;0;0;, 1;1;0;, 0;1;0;;
  2;
  3;0,1,2;,
  3;0,2,3;;
  MeshMaterialList {
    2;
    2;
    0, 1;
    Material M0 {
      1;1;1;1;; 16; 0;0;0;; 0;0;0;;
      TextureFilename { "a.png"; }
    }
    Material M1 {
      1;1;1;1;; 16; 0;0;0;; 0;0;0;;
      TextureFilename { "b.png"; }
    }
  }
}
`;
    const ir = parseDirectX(xText);
    let inFlight = 0;
    let maxInFlight = 0;
    const fakeLoader = {
      loadRelative: vi.fn(async (_base: string, texFile: string) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 10));
        inFlight -= 1;
        return { texture: null, resolvedPath: texFile };
      }),
    } as unknown as VfsTextureLoader;

    const built = await buildThreeGroupFromDirectX(ir, {
      modelPath: 'structures/test.x',
      textureLoader: fakeLoader,
    });
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    built.dispose();
  });

  it('R2-L07: VfsTextureLoader returns null immediately when disposed before or during readBytes', async () => {
    let resolveBytes!: (v: Uint8Array) => void;
    const pendingBytes = new Promise<Uint8Array>((resolve) => {
      resolveBytes = resolve;
    });
    const mockVfs = {
      label: 'mock',
      fileCount: 1,
      has: () => true,
      readBytes: vi.fn(() => pendingBytes),
      readText: vi.fn(),
      listFiles: () => [],
      getSize: () => 4,
      getEntry: () => undefined,
      findByExtension: () => [],
    };

    const loader = new VfsTextureLoader(mockVfs);
    const midFlight = loader.loadRelative('models/m.x', '../tex/a.png');
    loader.dispose();
    resolveBytes(new Uint8Array([1, 2, 3, 4]));
    const res1 = await midFlight;
    expect(res1.texture).toBeNull();

    // Calling loadRelative after dispose must not even touch vfs.readBytes
    const callCountAfterDispose = mockVfs.readBytes.mock.calls.length;
    const res2 = await loader.loadRelative('models/m.x', '../tex/b.png');
    expect(res2.texture).toBeNull();
    expect(mockVfs.readBytes.mock.calls.length).toBe(callCountAfterDispose);
  });

  it('R2-L12: binary DirectX tokenizer warns and aborts cleanly on unknown token IDs', () => {
    // Unknown token ID 0x9999 followed by a valid '{' (0x000a)
    const body = new Uint8Array([0x99, 0x99, 0x0a, 0x00]);
    const warnings: string[] = [];
    const tokens = tokenizeDirectXBinary(body, 32, warnings);

    expect(tokens.length).toBe(0);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain('0x9999');
  });

  it('R2-M14: PutBetween accounts for cant, preserves smooth normals, and flips negative-ratioX winding', () => {
    // 1. Cant-aware relative XY projection
    const p1 = { s: 0, distance: 0, x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: Math.PI / 6, curvature: 0, gradientPermille: 0, cant: 0 };
    const p2 = { s: 0, distance: 0, x: 4, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0, curvature: 0, gradientPermille: 0, cant: 0 };
    const relCanted = computeTrackRelativeXY(p1, p2, 3);
    const relLevel = computeTrackRelativeXY(p1, p2, 0);
    expect(relLevel.relX).toBeCloseTo(4, 5);
    expect(relLevel.relY).toBeCloseTo(0, 5);
    // With 30° roll, a horizontal 4m offset has non-zero local Y component
    expect(Math.abs(relCanted.relY)).toBeGreaterThan(1.5);

    // 2. Smooth normals preserved on non-indexed geometry
    const smoothGeom = new THREE.BufferGeometry();
    smoothGeom.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([0, 0, 0, 4, 0, 0, 4, 0, -10], 3),
    );
    smoothGeom.setAttribute(
      'normal',
      new THREE.Float32BufferAttribute([0.3, 0.9539, 0, -0.3, 0.9539, 0, 0, 1, 0], 3),
    );
    deformPutBetweenGeometry(smoothGeom, {
      span: 10,
      startRelX: 4,
      startRelY: 0,
      endRelX: 6,
      endRelY: 0,
      flag: 1,
    });
    const nAttr = smoothGeom.getAttribute('normal');
    // Distinct smooth normals at vertices 0 and 1 must NOT be flattened to identical face normal (0, 1, 0)
    expect(Math.abs(nAttr.getX(0) - nAttr.getX(1))).toBeGreaterThan(0.3);

    // 3. Negative ratioX flips triangle winding so front faces remain outward
    const crossGeom = new THREE.BufferGeometry();
    crossGeom.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([0, 0, -10, 4, 0, -10, 2, 1, -10], 3),
    );
    crossGeom.setIndex([0, 1, 2]);
    deformPutBetweenGeometry(crossGeom, {
      span: 10,
      startRelX: 4,
      startRelY: 0,
      endRelX: -4,
      endRelY: 0,
      flag: 1,
    });
    const idx = crossGeom.getIndex()!;
    // At z=-10 (t=1), ratioX = -1 < 0, so winding [0, 1, 2] must flip to [0, 2, 1]
    expect([idx.getX(0), idx.getX(1), idx.getX(2)]).toEqual([0, 2, 1]);
  });

  it('R2-L20 & R2-L21: CabPanelRenderer freezes needles at dt=0 and right-aligns/clips narrow timetable text', async () => {
    const fillCalls: Array<{ text: string; x: number; align: string }> = [];
    let currentAlign = 'left';
    const mockCtx = {
      save: vi.fn(),
      restore: vi.fn(),
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      scale: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      beginPath: vi.fn(),
      rect: vi.fn(),
      clip: vi.fn(),
      fillRect: vi.fn(),
      strokeRect: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      drawImage: vi.fn(),
      measureText: vi.fn((t: string) => ({ width: t.length * 6 })),
      fillText: vi.fn((text: string, x: number) => {
        fillCalls.push({ text, x, align: currentAlign });
      }),
      get textAlign() {
        return currentAlign;
      },
      set textAlign(v: string) {
        currentAlign = v;
      },
      font: '',
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      globalAlpha: 1,
    };
    const mockCanvas = {
      width: 1024,
      height: 768,
      parentElement: null,
      style: { display: 'block' },
      getContext: () => mockCtx,
    } as unknown as HTMLCanvasElement;

    const renderer = new CabPanelRenderer(mockCanvas);
    await renderer.loadPanel(new MemoryVfs('empty', []), {
      base: {
        daytimeImage: null,
        nighttimeImage: null,
        transparentColor: null,
        resolution: 1024,
        left: 0,
        top: 0,
        right: 1024,
        bottom: 768,
        centerX: 512,
        centerY: 384,
        originX: 512,
        originY: 256,
        perspective: 1,
      },
      elements: [
        {
          kind: 'needle',
          subject: 'kmph',
          x: 200,
          y: 200,
          radius: 80,
          minimum: 0,
          maximum: 120,
          initialAngleDeg: -120,
          lastAngleDeg: 120,
          naturalFreq: 12,
          dampingRatio: 0.5,
          stopPin: false,
          backstop: false,
          tiltDeg: 0,
          color: '#ffffff',
          daytimeImage: null,
          nighttimeImage: null,
          transparentColor: null,
          originX: null,
          originY: null,
          layer: 1,
        },
        {
          kind: 'timetable',
          x: 700,
          y: 100,
          width: 100,
          height: 120,
          daytimeImage: null,
          nighttimeImage: null,
          transparentColor: null,
          layer: 2,
        },
      ],
    });

    const telemetry = {
      distanceM: 0,
      speedMs: 25,
      speedKmh: 90,
      accelMs2: 0,
      powerNotch: 0,
      brakeNotch: 0,
      effectiveBrakeNotch: 0,
      reverser: 1 as const,
      isEmergencyBrake: false,
      bcKpa: 0,
      mrKpa: 800,
      erKpa: 490,
      bpKpa: 490,
      sapKpa: 0,
      currentA: 0,
      doorsClosed: true,
      doorsClosing: false,
      notchLabel: 'N',
      reverserLabel: 'F',
      constSpeedActive: false,
      holdingBrakeActive: false,
      compressorRunning: false,
      isWheelSlip: false,
      isWheelSlide: false,
      effectiveAdhesion: 0.3,
    };

    // Render twice with dt = 0: needle angle must stay at initialAngleDeg (-120 deg)
    renderer.render(telemetry, 0, {
      timetableStops: [
        {
          stationKey: 'st1',
          name: 'とても長い駅名サンプル',
          distance: 100,
          arrivalTimeSec: 36000,
          departureTimeSec: 36060,
          doorSide: -1,
          marginMin: -5,
          marginMax: 5,
          isPass: false,
          stoppageTimeSec: 20,
          defaultTimeSec: null,
          arrivalSoundKey: null,
          departureSoundKey: null,
        },
      ],
      currentDistanceM: 0,
    });
    const initialRad = (-120 * Math.PI) / 180;
    expect(mockCtx.rotate).toHaveBeenCalledWith(initialRad);

    // Timetable departure time must be right-aligned to el.x + el.width - 6 = 794
    const depCall = fillCalls.find((c) => c.text === '10:01:00');
    expect(depCall).toBeDefined();
    expect(depCall?.align).toBe('right');
    expect(depCall?.x).toBe(794);
  });

  it('R2-L25: demoLoader encodes relative path segments with encodeURIComponent', async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      requestedUrls.push(url);
      if (url.endsWith('manifest.json')) {
        return {
          ok: true,
          json: async () => ({
            label: 'Demo',
            files: ['Structures/Station #1/Platform A.x'],
          }),
        };
      }
      return {
        ok: true,
        arrayBuffer: async () => new Uint8Array([65]).buffer,
      };
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const vfs = await loadBuiltInDemoVfs();
      expect(vfs.has('Structures/Station #1/Platform A.x')).toBe(true);
      expect(
        requestedUrls.some((u) => u.endsWith('Structures/Station%20%231/Platform%20A.x')),
      ).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
