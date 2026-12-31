import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { DirectXParseError, parseDirectXText } from '../src/parsers/directx/index.ts';
import { buildThreeGroupFromDirectX } from '../src/render/index.ts';

describe('parsers/directx', () => {
  it('parses minimal-route rail.x and converts LH to RH in Three.js', async () => {
    const railPath = join(
      process.cwd(),
      'public',
      'fixtures',
      'minimal-route',
      'Route',
      'Structures',
      'rail.x',
    );
    const bytes = new Uint8Array(readFileSync(railPath));
    const ir = parseDirectXText(bytes);

    expect(ir.version).toBe('0303');
    expect(ir.floatBits).toBe(32);
    expect(ir.meshes).toHaveLength(1);
    const mesh = ir.meshes[0]!;
    expect(mesh.name).toBe('RailSegment');
    expect(mesh.vertices).toHaveLength(12);
    expect(mesh.faces).toHaveLength(2);
    expect(mesh.normals).toEqual([0, 1, 0]);
    expect(mesh.textureCoords).toHaveLength(8);
    expect(mesh.materials).toHaveLength(1);
    expect(mesh.materials[0]?.name).toBe('RailMat');

    const built = await buildThreeGroupFromDirectX(ir);
    expect(built.stats.meshCount).toBe(1);
    expect(built.stats.vertexCount).toBe(4);
    expect(built.stats.triangleCount).toBe(2);
    expect(built.stats.materialCount).toBe(1);

    const threeMesh = built.group.children[0] as THREE.Mesh;
    const pos = threeMesh.geometry.getAttribute('position') as THREE.BufferAttribute;
    expect(pos.count).toBe(6);
    // Original z = 5.0 should become -5.0 in right-handed Three.js coordinates
    const zValues = Array.from({ length: pos.count }, (_, i) => pos.getZ(i));
    expect(zValues).toContain(-5);
    expect(zValues).not.toContain(5);
    expect(threeMesh.geometry.getAttribute('uv')).toBeDefined();
    expect(threeMesh.geometry.getAttribute('normal')).toBeDefined();
    built.dispose();
  });

  it('parses Frame hierarchy and fan-triangulates quads in pole.x', async () => {
    const polePath = join(
      process.cwd(),
      'public',
      'fixtures',
      'minimal-route',
      'Route',
      'Structures',
      'pole.x',
    );
    const ir = parseDirectXText(new Uint8Array(readFileSync(polePath)));

    expect(ir.frames).toHaveLength(1);
    expect(ir.frames[0]?.name).toBe('CatenaryPole');
    expect(ir.frames[0]?.meshes).toHaveLength(1);
    expect(ir.frames[0]?.meshes[0]?.faces).toHaveLength(4);

    const built = await buildThreeGroupFromDirectX(ir);
    // 4 quads -> 8 triangles
    expect(built.stats.triangleCount).toBe(8);
    built.dispose();
  });

  it('supports MeshVertexColors, Material references, FrameTransformMatrix, Shift-JIS TextureFilename, and unknown block skipping', async () => {
    // "駅" in Shift_JIS is 0x89 0x77
    const prefix = new TextEncoder().encode(`xof 0303txt 0032
# Top-level comment
template CustomMeta {
 <11111111-2222-3333-4444-555555555555>
 DWORD flags;
}

Material SharedMat {
 1.0; 0.8; 0.6; 0.5;;
 32.0;
 0.2; 0.2; 0.2;;
 0.0; 0.0; 0.0;;
 TextureFilename { "tex\\\\`);
    const sjisChar = new Uint8Array([0x89, 0x77]);
    const suffix = new TextEncoder().encode(`.dds"; }
}

Frame RootFrame {
 FrameTransformMatrix {
  1.0, 0.0, 0.0, 0.0,
  0.0, 1.0, 0.0, 0.0,
  0.0, 0.0, 1.0, 0.0,
  2.0, 3.0, 10.0, 1.0;;
 }
 Mesh Tri {
  3;
  0.0; 0.0; 0.0;,
  1.0; 0.0; 0.0;,
  0.0; 1.0; 0.0;;
  1;
  3;0,1,2;;
  MeshVertexColors {
   3;
   0; 1.0; 0.0; 0.0; 1.0;,
   1; 0.0; 1.0; 0.0; 1.0;,
   2; 0.0; 0.0; 1.0; 1.0;;
  }
  MeshMaterialList {
   1;
   1;
   0;;
   { SharedMat }
  }
  DeclData {
   0;
  }
 }
}
`);
    const bytes = new Uint8Array(prefix.length + sjisChar.length + suffix.length);
    bytes.set(prefix, 0);
    bytes.set(sjisChar, prefix.length);
    bytes.set(suffix, prefix.length + sjisChar.length);

    const ir = parseDirectXText(bytes);
    expect(ir.encoding).toBe('shift_jis');
    expect(ir.warnings).toContain('Skipped unsupported template: DeclData');
    expect(ir.frames).toHaveLength(1);
    const frame = ir.frames[0]!;
    expect(frame.transform).toHaveLength(16);
    const mesh = frame.meshes[0]!;
    expect(mesh.vertexColors).toHaveLength(3);
    expect(mesh.materials).toHaveLength(1);
    expect(mesh.materials[0]?.textureFilename).toBe('tex\\駅.dds');

    const built = await buildThreeGroupFromDirectX(ir);
    const frameGroup = built.group.children[0] as THREE.Group;
    const pos = new THREE.Vector3().setFromMatrixPosition(frameGroup.matrix);
    // DirectX translation (2, 3, 10) -> Three.js right-handed (2, 3, -10)
    expect(pos.x).toBeCloseTo(2);
    expect(pos.y).toBeCloseTo(3);
    expect(pos.z).toBeCloseTo(-10);

    const threeMesh = frameGroup.children[0] as THREE.Mesh;
    expect(threeMesh.geometry.getAttribute('color')).toBeDefined();
    const mat = threeMesh.material as THREE.MeshPhongMaterial;
    expect(mat.vertexColors).toBe(true);
    expect(mat.transparent).toBe(true);
    expect(mat.opacity).toBeCloseTo(0.5);
    built.dispose();
  });

  it('rejects binary DirectX .x files cleanly', () => {
    expect(() => parseDirectXText('xof 0303bin 0032\x00\x00')).toThrow(DirectXParseError);
  });
});
