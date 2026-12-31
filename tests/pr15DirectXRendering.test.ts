import { deflateSync } from 'fflate';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  decodeDirectXBinaryString,
  decompressDirectXMszip,
  parseDirectXText,
} from '../src/parsers/directx/index.ts';
import {
  buildThreeGroupFromDirectX,
  classifyTextureAlpha,
} from '../src/render/index.ts';

function buildMszipPayload(blocks: Uint8Array[]): Uint8Array {
  const chunkParts: Uint8Array[] = [];
  let prevDict: Uint8Array | undefined;
  let totalUncomp = 0;

  for (const plain of blocks) {
    totalUncomp += plain.length;
    const deflated = deflateSync(plain, {
      level: 6,
      dictionary: prevDict,
    } as Parameters<typeof deflateSync>[1]);
    const compLen = deflated.length + 2; // includes 'CK'
    const header = new Uint8Array(6);
    const dv = new DataView(header.buffer);
    dv.setUint16(0, plain.length, true);
    dv.setUint16(2, compLen, true);
    header[4] = 0x43; // 'C'
    header[5] = 0x4b; // 'K'
    chunkParts.push(header, deflated);

    if (plain.length >= 32768) {
      prevDict = plain.subarray(plain.length - 32768);
    } else if (prevDict) {
      const keep = Math.min(prevDict.length, 32768 - plain.length);
      const next = new Uint8Array(keep + plain.length);
      next.set(prevDict.subarray(prevDict.length - keep), 0);
      next.set(plain, keep);
      prevDict = next;
    } else {
      prevDict = plain;
    }
  }

  const totalLen = 4 + chunkParts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(totalLen);
  new DataView(out.buffer).setUint32(0, totalUncomp, true);
  let pos = 4;
  for (const p of chunkParts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

describe('PR #15: DirectX MSZIP/Shift-JIS, Transparency, Culling, Deduplication & Vertex Alpha (R-06..R-09, R-13)', () => {
  it('R-09: decompresses multi-block MSZIP with 32KB sliding dictionary and decodes Shift-JIS binary strings', () => {
    const repeatedPattern = new TextEncoder().encode('MeshVertex_0123456789_BVE_TOKYU_TOYOKO_');
    const block1 = new Uint8Array(repeatedPattern.length * 100);
    const block2 = new Uint8Array(repeatedPattern.length * 100);
    for (let i = 0; i < 100; i++) {
      block1.set(repeatedPattern, i * repeatedPattern.length);
      block2.set(repeatedPattern, i * repeatedPattern.length);
    }

    const payload = buildMszipPayload([block1, block2]);
    const restored = decompressDirectXMszip(payload);
    expect(restored.length).toBe(block1.length + block2.length);
    expect(restored.subarray(0, block1.length)).toEqual(block1);
    expect(restored.subarray(block1.length)).toEqual(block2);

    // Shift-JIS bytes for "渋谷" (0x8f 0x61 0x92 0x4a = 渋谷? Actually 渋=8F 61, 谷=92 4A? Use exact SJIS: 東=93 8C, 京=8B 9E)
    const sjisTokyo = new Uint8Array([0x93, 0x8c, 0x8b, 0x9e]);
    expect(decodeDirectXBinaryString(sjisTokyo)).toBe('東京');

    // Valid UTF-8 still decodes as UTF-8
    const utf8Tokyo = new TextEncoder().encode('東京');
    expect(decodeDirectXBinaryString(utf8Tokyo)).toBe('東京');
  });

  it('R-06: classifies texture alpha cleanly into opaque, cutout, and blend', () => {
    const opaque = new Uint8ClampedArray([
      255, 0, 0, 255,
      0, 255, 0, 255,
    ]);
    expect(classifyTextureAlpha(opaque)).toBe('opaque');

    const cutout = new Uint8ClampedArray([
      255, 0, 0, 255,
      0, 255, 0, 0,
    ]);
    expect(classifyTextureAlpha(cutout)).toBe('cutout');

    const blend = new Uint8ClampedArray(12 * 4);
    for (let i = 0; i < 12; i++) {
      blend[i * 4] = 200;
      blend[i * 4 + 1] = 220;
      blend[i * 4 + 2] = 255;
      blend[i * 4 + 3] = 128;
    }
    expect(classifyTextureAlpha(blend)).toBe('blend');
  });

  it('R-07 / R-08: deduplicates identical materials and uses FrontSide backface culling for opaque solids', async () => {
    const xText = `xof 0303txt 0032
Mesh TwoSlots {
  4;
  0.0; 0.0; 0.0;,
  1.0; 0.0; 0.0;,
  1.0; 1.0; 0.0;,
  0.0; 1.0; 0.0;;
  2;
  3; 0, 1, 2;,
  3; 0, 2, 3;;
  MeshMaterialList {
    2;
    2;
    0,
    1;;
    Material MatA {
      0.5; 0.6; 0.7; 1.0;;
      16.0;
      0.1; 0.1; 0.1;;
      0.0; 0.0; 0.0;;
    }
    Material MatB {
      0.5; 0.6; 0.7; 1.0;;
      16.0;
      0.1; 0.1; 0.1;;
      0.0; 0.0; 0.0;;
    }
  }
}`;
    const ir = parseDirectXText(xText);
    const built = await buildThreeGroupFromDirectX(ir);

    expect(built.stats.materialCount).toBe(2);
    expect(built.stats.uniqueMaterialCount).toBe(1);

    const mesh = built.group.children[0] as THREE.Mesh;
    const mats = mesh.material as THREE.MeshPhongMaterial[];
    expect(mats[0]).toBe(mats[1]);
    // Opaque solid uses FrontSide backface culling (R-08)
    expect(mats[0]!.side).toBe(THREE.FrontSide);
    expect(mats[0]!.transparent).toBe(false);
    expect(mats[0]!.depthWrite).toBe(true);
    expect(mats[0]!.alphaTest).toBe(0);
    expect(mesh.renderOrder).toBe(0);
    built.dispose();
  });

  it('R-13: preserves RGBA vertex color alpha (itemSize = 4) and enables transparent blend rendering', async () => {
    const xText = `xof 0303txt 0032
Mesh VertexAlphaTri {
  3;
  0.0; 0.0; 0.0;,
  1.0; 0.0; 0.0;,
  0.0; 1.0; 0.0;;
  1;
  3; 0, 1, 2;;
  MeshVertexColors {
    3;
    0; 1.0; 0.0; 0.0; 0.5;,
    1; 0.0; 1.0; 0.0; 0.75;,
    2; 0.0; 0.0; 1.0; 1.0;;
  }
}`;
    const ir = parseDirectXText(xText);
    const built = await buildThreeGroupFromDirectX(ir);
    const mesh = built.group.children[0] as THREE.Mesh;
    const colorAttr = mesh.geometry.getAttribute('color') as THREE.BufferAttribute;

    expect(colorAttr.itemSize).toBe(4);
    expect(colorAttr.getW(0)).toBeCloseTo(0.5, 5);
    // Because of LH->RH winding flip (0, 2, 1), vertex 1 is at slot 2 and vertex 2 is at slot 1
    expect(colorAttr.getW(1)).toBeCloseTo(1.0, 5);
    expect(colorAttr.getW(2)).toBeCloseTo(0.75, 5);

    const mat = mesh.material as THREE.MeshPhongMaterial;
    expect(mat.transparent).toBe(true);
    expect(mat.depthWrite).toBe(false);
    expect(mat.side).toBe(THREE.DoubleSide);
    expect(mesh.renderOrder).toBe(2);
    built.dispose();
  });
});
