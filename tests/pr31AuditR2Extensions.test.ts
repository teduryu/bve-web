import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { parseDirectXText } from '../src/parsers/directx/index.ts';
import { buildThreeGroupFromDirectX } from '../src/render/index.ts';
import { deformPutBetweenVertex } from '../src/render/routeTransform.ts';

describe('PR #31 — Round-2 Audit Phase 6 (Optional Feature Extensions)', () => {
  it('R2-L08: splits mixed opaque and translucent material sub-groups into separate child meshes', async () => {
    const xText = `xof 0303txt 0032
Mesh StationWall {
  6;
  0.0; 0.0; 0.0;,
  1.0; 0.0; 0.0;,
  0.0; 1.0; 0.0;,
  2.0; 0.0; 0.0;,
  3.0; 0.0; 0.0;,
  2.0; 1.0; 0.0;;
  2;
  3; 0, 1, 2;,
  3; 3, 4, 5;;
  MeshMaterialList {
    2;
    2;
    0,
    1;;
    Material Concrete {
      0.7; 0.7; 0.7; 1.0;;
      16.0;
      0.1; 0.1; 0.1;;
      0.0; 0.0; 0.0;;
    }
    Material Glass {
      0.6; 0.8; 1.0; 0.45;;
      64.0;
      0.5; 0.5; 0.5;;
      0.0; 0.0; 0.0;;
    }
  }
}`;
    const ir = parseDirectXText(xText);
    const built = await buildThreeGroupFromDirectX(ir);

    expect(built.group.children).toHaveLength(2);
    const opaqueChild = built.group.children[0] as THREE.Mesh;
    const blendChild = built.group.children[1] as THREE.Mesh;

    expect(opaqueChild.name).toBe('StationWall_opaque');
    expect(opaqueChild.renderOrder).toBe(0);
    expect((opaqueChild.material as THREE.MeshPhongMaterial).transparent).toBe(false);
    expect((opaqueChild.material as THREE.MeshPhongMaterial).depthWrite).toBe(true);

    expect(blendChild.name).toBe('StationWall_translucent');
    expect(blendChild.renderOrder).toBe(2);
    expect((blendChild.material as THREE.MeshPhongMaterial).transparent).toBe(true);
    expect((blendChild.material as THREE.MeshPhongMaterial).depthWrite).toBe(false);
    expect(built.stats.meshCount).toBe(2);
    expect(built.stats.triangleCount).toBe(2);

    built.dispose();
  });

  it('R2-L42: supports optional linear u extrapolation for PutBetween overhangs when flag === 0', () => {
    const baseParams = {
      span: 10,
      startRelX: 4,
      startRelY: 2,
      endRelX: 4,
      endRelY: 2,
      flag: 0,
    };

    // Default (clamped u in [0, 1]): overhang vertex at vx = 6 (u = 1.5) clamps to u = 1 -> newY = 0 + 1 * 2 = 2
    const [, clampedY] = deformPutBetweenVertex(6, 0, 0, baseParams);
    expect(clampedY).toBeCloseTo(2.0, 5);

    // Optional extrapolateOverhangY = true: vx = 6 (u = 1.5) extrapolates linearly -> newY = 0 + 1.5 * 2 = 3
    const [, extrapPosY] = deformPutBetweenVertex(6, 0, 0, {
      ...baseParams,
      extrapolateOverhangY: true,
    });
    expect(extrapPosY).toBeCloseTo(3.0, 5);

    // Negative overhang vx = -2 (u = -0.5) extrapolates linearly -> newY = 0 + (-0.5) * 2 = -1
    const [, extrapNegY] = deformPutBetweenVertex(-2, 0, 0, {
      ...baseParams,
      extrapolateOverhangY: true,
    });
    expect(extrapNegY).toBeCloseTo(-1.0, 5);
  });
});
