import * as THREE from 'three';
import type {
  DirectXFrame,
  DirectXMaterial,
  DirectXMesh,
  DirectXSceneIR,
} from '../parsers/directx/index.ts';
import type { VfsTextureLoader } from './textureLoader.ts';

export interface BuildXOptions {
  /** Base VFS path of the .x file, used to resolve relative TextureFilename paths */
  modelPath?: string;
  /** Optional VFS texture loader; omit in headless/unit-test environments */
  textureLoader?: VfsTextureLoader;
  /** Render both sides of faces (recommended for BVE thin structures/signs). Default: true */
  doubleSide?: boolean;
  /** Convert Direct3D left-handed coords to Three.js right-handed coords. Default: true */
  convertLeftHanded?: boolean;
}

export interface BuiltXModel {
  group: THREE.Group;
  stats: {
    meshCount: number;
    vertexCount: number;
    triangleCount: number;
    materialCount: number;
    loadedTextureCount: number;
  };
  warnings: string[];
  dispose: () => void;
}

const FLIP_Z_MATRIX = new THREE.Matrix4().makeScale(1, 1, -1);

function convertDirectXMatrix(rowMajor16: number[], convertLeftHanded: boolean): THREE.Matrix4 {
  // DirectX row-major array laid out sequentially equals its column-major transpose
  const mat = new THREE.Matrix4().fromArray(rowMajor16);
  if (convertLeftHanded) {
    mat.premultiply(FLIP_Z_MATRIX).multiply(FLIP_Z_MATRIX);
  }
  return mat;
}

interface MaterialBucket {
  positions: number[];
  normals: number[];
  uvs: number[];
  colors: number[];
}

function buildGeometryFromDirectXMesh(
  mesh: DirectXMesh,
  convertLeftHanded: boolean,
): { geometry: THREE.BufferGeometry; triangleCount: number; materialSlots: number[] } {
  const zSign = convertLeftHanded ? -1 : 1;
  const hasNormals = Boolean(mesh.normals && mesh.normals.length > 0 && mesh.faceNormals);
  const hasUvs = Boolean(mesh.textureCoords && mesh.textureCoords.length > 0);
  const hasColors = Boolean(mesh.vertexColors && mesh.vertexColors.length > 0);

  // Build vertex color lookup map if present
  let colorByVert: Map<number, [number, number, number]> | null = null;
  if (hasColors && mesh.vertexColors) {
    colorByVert = new Map();
    for (const vc of mesh.vertexColors) {
      colorByVert.set(vc.index, [vc.r, vc.g, vc.b]);
    }
  }

  const numMaterials = Math.max(1, mesh.materials.length);
  const buckets = new Map<number, MaterialBucket>();
  let triangleCount = 0;

  function getBucket(matIndex: number): MaterialBucket {
    let b = buckets.get(matIndex);
    if (!b) {
      b = { positions: [], normals: [], uvs: [], colors: [] };
      buckets.set(matIndex, b);
    }
    return b;
  }

  const pushVertex = (bucket: MaterialBucket, vIdx: number, nIdx: number | undefined): void => {
    const vx = mesh.vertices[vIdx * 3] ?? 0;
    const vy = mesh.vertices[vIdx * 3 + 1] ?? 0;
    const vz = (mesh.vertices[vIdx * 3 + 2] ?? 0) * zSign;
    bucket.positions.push(vx, vy, vz);

    if (hasNormals && mesh.normals) {
      const ni = nIdx ?? vIdx;
      const nx = mesh.normals[ni * 3] ?? 0;
      const ny = mesh.normals[ni * 3 + 1] ?? 1;
      const nz = (mesh.normals[ni * 3 + 2] ?? 0) * zSign;
      bucket.normals.push(nx, ny, nz);
    }

    if (hasUvs && mesh.textureCoords) {
      const u = mesh.textureCoords[vIdx * 2] ?? 0;
      const v = mesh.textureCoords[vIdx * 2 + 1] ?? 0;
      bucket.uvs.push(u, v);
    }

    if (colorByVert) {
      const c = colorByVert.get(vIdx) ?? [1, 1, 1];
      bucket.colors.push(c[0], c[1], c[2]);
    }
  };

  for (let f = 0; f < mesh.faces.length; f++) {
    const face = mesh.faces[f]!;
    if (face.length < 3) continue;

    let rawMatIdx = 0;
    if (mesh.faceMaterialIndices.length === 1) {
      rawMatIdx = mesh.faceMaterialIndices[0]!;
    } else if (f < mesh.faceMaterialIndices.length) {
      rawMatIdx = mesh.faceMaterialIndices[f]!;
    }
    const matIdx = rawMatIdx >= 0 && rawMatIdx < numMaterials ? rawMatIdx : 0;
    const bucket = getBucket(matIdx);
    const faceNorm = mesh.faceNormals?.[f];

    // Fan-triangulate n-gon. Reverse winding (0, k+1, k) when converting Direct3D CW LH -> Three.js CCW RH.
    for (let k = 1; k < face.length - 1; k++) {
      const i0 = 0;
      const i1 = convertLeftHanded ? k + 1 : k;
      const i2 = convertLeftHanded ? k : k + 1;

      pushVertex(bucket, face[i0]!, faceNorm?.[i0]);
      pushVertex(bucket, face[i1]!, faceNorm?.[i1]);
      pushVertex(bucket, face[i2]!, faceNorm?.[i2]);
      triangleCount += 1;
    }
  }

  const allPositions: number[] = [];
  const allNormals: number[] = [];
  const allUvs: number[] = [];
  const allColors: number[] = [];
  const materialSlots: number[] = [];

  const geometry = new THREE.BufferGeometry();
  const sortedMatIndices = Array.from(buckets.keys()).sort((a, b) => a - b);

  for (const matIdx of sortedMatIndices) {
    const b = buckets.get(matIdx)!;
    const startVertex = allPositions.length / 3;
    const countVertices = b.positions.length / 3;
    const groupIndex = materialSlots.length;
    materialSlots.push(matIdx);

    for (let i = 0; i < b.positions.length; i++) allPositions.push(b.positions[i]!);
    if (hasNormals) {
      for (let i = 0; i < b.normals.length; i++) allNormals.push(b.normals[i]!);
    }
    if (hasUvs) {
      for (let i = 0; i < b.uvs.length; i++) allUvs.push(b.uvs[i]!);
    }
    if (colorByVert) {
      for (let i = 0; i < b.colors.length; i++) allColors.push(b.colors[i]!);
    }

    geometry.addGroup(startVertex, countVertices, groupIndex);
  }

  geometry.setAttribute('position', new THREE.Float32BufferAttribute(allPositions, 3));
  if (hasNormals && allNormals.length === allPositions.length) {
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(allNormals, 3));
  } else {
    geometry.computeVertexNormals();
  }
  if (hasUvs && allUvs.length === (allPositions.length / 3) * 2) {
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(allUvs, 2));
  }
  if (colorByVert && allColors.length === allPositions.length) {
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(allColors, 3));
  }
  geometry.computeBoundingSphere();

  return { geometry, triangleCount, materialSlots };
}

async function createThreeMaterial(
  mat: DirectXMaterial | undefined,
  hasVertexColors: boolean,
  options: BuildXOptions,
  warnings: string[],
  counters: { loadedTextureCount: number },
): Promise<THREE.MeshPhongMaterial> {
  const side = (options.doubleSide ?? true) ? THREE.DoubleSide : THREE.FrontSide;
  const fc = mat?.faceColor ?? [0.78, 0.78, 0.78, 1];
  const sc = mat?.specularColor ?? [0.15, 0.15, 0.15];
  const ec = mat?.emissiveColor ?? [0, 0, 0];
  const opacity = Number.isFinite(fc[3]) ? Math.min(1, Math.max(0, fc[3])) : 1;

  let map: THREE.Texture | null = null;
  if (mat?.textureFilename && options.textureLoader && options.modelPath) {
    const res = await options.textureLoader.loadRelative(options.modelPath, mat.textureFilename);
    if (res.texture) {
      map = res.texture;
      counters.loadedTextureCount += 1;
    } else if (res.warning) {
      warnings.push(res.warning);
    }
  }

  return new THREE.MeshPhongMaterial({
    name: mat?.name || '',
    color: new THREE.Color(fc[0], fc[1], fc[2]),
    specular: new THREE.Color(sc[0], sc[1], sc[2]),
    emissive: new THREE.Color(ec[0], ec[1], ec[2]),
    shininess: Math.max(0, Math.min(256, mat?.power ?? 16)),
    opacity,
    transparent: opacity < 0.999,
    alphaTest: map ? 0.1 : 0,
    map,
    vertexColors: hasVertexColors,
    side,
  });
}

/**
 * Converts a parsed `DirectXSceneIR` into a Three.js `Group` with proper coordinate conversion,
 * per-material draw groups, vertex colors, and optional VFS-backed textures (PNG/BMP/JPG/DDS).
 */
export async function buildThreeGroupFromDirectX(
  ir: DirectXSceneIR,
  options: BuildXOptions = {},
): Promise<BuiltXModel> {
  const convertLeftHanded = options.convertLeftHanded ?? true;
  const root = new THREE.Group();
  root.name = options.modelPath ?? 'DirectXModel';

  const geometries: THREE.BufferGeometry[] = [];
  const materials: THREE.Material[] = [];
  const warnings = [...ir.warnings];
  const counters = {
    meshCount: 0,
    vertexCount: 0,
    triangleCount: 0,
    materialCount: 0,
    loadedTextureCount: 0,
  };

  async function buildMeshNode(mesh: DirectXMesh): Promise<THREE.Mesh> {
    const { geometry, triangleCount, materialSlots } = buildGeometryFromDirectXMesh(
      mesh,
      convertLeftHanded,
    );
    geometries.push(geometry);

    const hasVertexColors = Boolean(mesh.vertexColors && mesh.vertexColors.length > 0);
    const threeMats: THREE.Material[] = [];

    for (const slot of materialSlots) {
      const dxMat = mesh.materials[slot];
      const threeMat = await createThreeMaterial(dxMat, hasVertexColors, options, warnings, counters);
      threeMats.push(threeMat);
      materials.push(threeMat);
    }

    const materialArg = threeMats.length === 1 ? threeMats[0]! : threeMats;
    const threeMesh = new THREE.Mesh(geometry, materialArg);
    threeMesh.name = mesh.name || `Mesh_${counters.meshCount}`;

    counters.meshCount += 1;
    counters.vertexCount += mesh.vertices.length / 3;
    counters.triangleCount += triangleCount;
    counters.materialCount += threeMats.length;

    return threeMesh;
  }

  async function buildFrameNode(frame: DirectXFrame): Promise<THREE.Group> {
    const group = new THREE.Group();
    group.name = frame.name || 'Frame';

    if (frame.transform && frame.transform.length === 16) {
      const mat = convertDirectXMatrix(frame.transform, convertLeftHanded);
      group.matrixAutoUpdate = false;
      group.matrix.copy(mat);
      group.matrixWorldNeedsUpdate = true;
    }

    for (const mesh of frame.meshes) {
      group.add(await buildMeshNode(mesh));
    }
    for (const child of frame.children) {
      group.add(await buildFrameNode(child));
    }
    return group;
  }

  for (const mesh of ir.meshes) {
    root.add(await buildMeshNode(mesh));
  }
  for (const frame of ir.frames) {
    root.add(await buildFrameNode(frame));
  }

  return {
    group: root,
    stats: counters,
    warnings,
    dispose: () => {
      for (const g of geometries) g.dispose();
      for (const m of materials) m.dispose();
    },
  };
}
