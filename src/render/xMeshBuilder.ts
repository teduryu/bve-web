import * as THREE from 'three';
import type {
  DirectXFrame,
  DirectXMaterial,
  DirectXMesh,
  DirectXSceneIR,
} from '../parsers/directx/index.ts';
import type { TextureAlphaMode, VfsTextureLoader } from './textureLoader.ts';

export interface BuildXOptions {
  /** Base VFS path of the .x file, used to resolve relative TextureFilename paths */
  modelPath?: string;
  /** Optional VFS texture loader; omit in headless/unit-test environments */
  textureLoader?: VfsTextureLoader;
  /** Render both sides of all faces (when omitted/false, opaque faces use FrontSide backface culling while cutout/blend faces use DoubleSide). */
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
    uniqueMaterialCount: number;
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
  hasVertexAlpha: boolean;
}

function buildGeometryFromDirectXMesh(
  mesh: DirectXMesh,
  convertLeftHanded: boolean,
): {
  geometry: THREE.BufferGeometry;
  triangleCount: number;
  materialSlots: number[];
  slotHasVertexAlpha: Map<number, boolean>;
} {
  const zSign = convertLeftHanded ? -1 : 1;
  const hasNormals = Boolean(mesh.normals && mesh.normals.length >= 3);
  const hasUvs = Boolean(mesh.textureCoords && mesh.textureCoords.length > 0);
  const hasColors = Boolean(mesh.vertexColors && mesh.vertexColors.length > 0);

  // Build RGBA vertex color lookup map (preserving vertex alpha `vc.a` — R-13)
  let colorByVert: Map<number, [number, number, number, number]> | null = null;
  if (hasColors && mesh.vertexColors) {
    colorByVert = new Map();
    for (const vc of mesh.vertexColors) {
      const a = Number.isFinite(vc.a) ? Math.max(0, Math.min(1, vc.a)) : 1;
      colorByVert.set(vc.index, [vc.r, vc.g, vc.b, a]);
    }
  }

  const numMaterials = Math.max(1, mesh.materials.length);
  const buckets = new Map<number, MaterialBucket>();
  let triangleCount = 0;

  function getBucket(matIndex: number): MaterialBucket {
    let b = buckets.get(matIndex);
    if (!b) {
      b = { positions: [], normals: [], uvs: [], colors: [], hasVertexAlpha: false };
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
      const base = ni * 3;
      if (base >= 0 && base + 2 < mesh.normals.length) {
        const nx = mesh.normals[base]!;
        const ny = mesh.normals[base + 1]!;
        const nz = mesh.normals[base + 2]! * zSign;
        bucket.normals.push(nx, ny, nz);
      } else {
        bucket.normals.push(0, 1, 0);
      }
    }

    if (hasUvs && mesh.textureCoords) {
      const u = mesh.textureCoords[vIdx * 2] ?? 0;
      const v = mesh.textureCoords[vIdx * 2 + 1] ?? 0;
      bucket.uvs.push(u, v);
    }

    if (colorByVert) {
      const c = colorByVert.get(vIdx) ?? [1, 1, 1, 1];
      if (c[3] < 0.999) bucket.hasVertexAlpha = true;
      bucket.colors.push(c[0], c[1], c[2], c[3]);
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
  if (colorByVert && allColors.length === (allPositions.length / 3) * 4) {
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(allColors, 4));
  }
  geometry.computeBoundingSphere();

  const slotHasVertexAlpha = new Map<number, boolean>();
  for (const slot of materialSlots) {
    slotHasVertexAlpha.set(slot, buckets.get(slot)?.hasVertexAlpha ?? false);
  }
  return { geometry, triangleCount, materialSlots, slotHasVertexAlpha };
}

function buildMaterialDedupKey(
  mat: DirectXMaterial | undefined,
  hasVertexColors: boolean,
  hasVertexAlpha: boolean,
  alphaMode: TextureAlphaMode,
  doubleSide: boolean,
  texKey: string,
): string {
  const fc = mat?.faceColor ?? [0.78, 0.78, 0.78, 1];
  const sc = mat?.specularColor ?? [0.15, 0.15, 0.15];
  const ec = mat?.emissiveColor ?? [0, 0, 0];
  const p = Math.max(0, Math.min(256, mat?.power ?? 16));
  return [
    fc.map((v) => v.toFixed(4)).join(','),
    sc.map((v) => v.toFixed(4)).join(','),
    ec.map((v) => v.toFixed(4)).join(','),
    p.toFixed(2),
    texKey,
    hasVertexColors ? 1 : 0,
    hasVertexAlpha ? 1 : 0,
    alphaMode,
    doubleSide ? 1 : 0,
  ].join('|');
}

async function createOrReuseThreeMaterial(
  mat: DirectXMaterial | undefined,
  hasVertexColors: boolean,
  hasVertexAlpha: boolean,
  options: BuildXOptions,
  warnings: string[],
  counters: { loadedTextureCount: number; uniqueMaterialCount: number; loadedTexturePaths: Set<string> },
  matCache: Map<string, THREE.MeshPhongMaterial>,
  uniqueMats: THREE.Material[],
): Promise<THREE.MeshPhongMaterial> {
  const fc = mat?.faceColor ?? [0.78, 0.78, 0.78, 1];
  const sc = mat?.specularColor ?? [0.15, 0.15, 0.15];
  const ec = mat?.emissiveColor ?? [0, 0, 0];
  const opacity = Number.isFinite(fc[3]) ? Math.min(1, Math.max(0, fc[3])) : 1;

  let map: THREE.Texture | null = null;
  let alphaMode: TextureAlphaMode = 'opaque';
  let texKey = '';
  if (mat?.textureFilename && options.textureLoader && options.modelPath) {
    texKey = mat.textureFilename.toLowerCase();
    const res = await options.textureLoader.loadRelative(options.modelPath, mat.textureFilename);
    if (res.texture) {
      map = res.texture;
      alphaMode = res.alphaMode ?? 'opaque';
      if (!counters.loadedTexturePaths.has(texKey)) {
        counters.loadedTexturePaths.add(texKey);
        counters.loadedTextureCount = counters.loadedTexturePaths.size;
      }
    } else if (res.warning) {
      warnings.push(res.warning);
    }
  }

  const isBlend = opacity < 0.999 || hasVertexAlpha || alphaMode === 'blend';
  const isCutout = !isBlend && alphaMode === 'cutout';
  // R-08: Enable backface culling (FrontSide) for opaque solids unless caller explicitly forces doubleSide.
  const useDoubleSide = Boolean(options.doubleSide) || isBlend || isCutout;
  const side = useDoubleSide ? THREE.DoubleSide : THREE.FrontSide;

  // R-07: Deduplicate identical materials within a model
  const key = buildMaterialDedupKey(mat, hasVertexColors, hasVertexAlpha, alphaMode, useDoubleSide, texKey);
  const existing = matCache.get(key);
  if (existing) return existing;

  const threeMat = new THREE.MeshPhongMaterial({
    name: mat?.name || '',
    color: new THREE.Color().setRGB(fc[0], fc[1], fc[2], THREE.SRGBColorSpace),
    specular: new THREE.Color().setRGB(sc[0], sc[1], sc[2], THREE.SRGBColorSpace),
    emissive: new THREE.Color().setRGB(ec[0], ec[1], ec[2], THREE.SRGBColorSpace),
    shininess: Math.max(0, Math.min(256, mat?.power ?? 16)),
    opacity,
    transparent: isBlend,
    depthWrite: !isBlend,
    alphaTest: isCutout ? 0.45 : 0,
    map,
    vertexColors: hasVertexColors,
    side,
  });

  matCache.set(key, threeMat);
  uniqueMats.push(threeMat);
  counters.uniqueMaterialCount += 1;
  return threeMat;
}

/**
 * Converts a parsed `DirectXSceneIR` into a Three.js `Group` with proper coordinate conversion,
 * per-material draw groups, RGBA vertex colors, alpha classification, backface culling,
 * material deduplication, and optional VFS-backed textures (PNG/BMP/JPG/DDS).
 */
export async function buildThreeGroupFromDirectX(
  ir: DirectXSceneIR,
  options: BuildXOptions = {},
): Promise<BuiltXModel> {
  const convertLeftHanded = options.convertLeftHanded ?? true;
  const root = new THREE.Group();
  root.name = options.modelPath ?? 'DirectXModel';

  const geometries: THREE.BufferGeometry[] = [];
  const uniqueMaterials: THREE.Material[] = [];
  const matCache = new Map<string, THREE.MeshPhongMaterial>();
  const warnings = [...ir.warnings];
  const loadedTexturePaths = new Set<string>();
  const counters = {
    meshCount: 0,
    vertexCount: 0,
    triangleCount: 0,
    materialCount: 0,
    uniqueMaterialCount: 0,
    loadedTextureCount: 0,
    loadedTexturePaths,
  };

  async function buildMeshNode(mesh: DirectXMesh): Promise<THREE.Mesh> {
    const { geometry, triangleCount, materialSlots, slotHasVertexAlpha } = buildGeometryFromDirectXMesh(
      mesh,
      convertLeftHanded,
    );
    geometries.push(geometry);

    const hasVertexColors = Boolean(mesh.vertexColors && mesh.vertexColors.length > 0);
    const threeMats: THREE.Material[] = [];
    let anyBlend = false;
    let anyCutout = false;

    for (const slot of materialSlots) {
      const dxMat = mesh.materials[slot];
      const bucketVertexAlpha = slotHasVertexAlpha.get(slot) ?? false;
      const threeMat = await createOrReuseThreeMaterial(
        dxMat,
        hasVertexColors,
        bucketVertexAlpha,
        options,
        warnings,
        counters,
        matCache,
        uniqueMaterials,
      );
      if (threeMat.transparent) anyBlend = true;
      else if (threeMat.alphaTest > 0) anyCutout = true;
      threeMats.push(threeMat);
    }

    const materialArg = threeMats.length === 1 ? threeMats[0]! : threeMats;
    const threeMesh = new THREE.Mesh(geometry, materialArg);
    threeMesh.name = mesh.name || `Mesh_${counters.meshCount}`;
    // R-06: Draw opaque -> cutout -> semi-transparent
    threeMesh.renderOrder = anyBlend ? 2 : anyCutout ? 1 : 0;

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

  // R2-L11: Pre-fetch all unique texture files in parallel so VfsTextureLoader caches them concurrently.
  if (options.textureLoader && options.modelPath) {
    const uniqueTexFiles = new Set<string>();
    const collectMeshTextures = (m: DirectXMesh): void => {
      for (const mat of m.materials) {
        if (mat.textureFilename) uniqueTexFiles.add(mat.textureFilename);
      }
    };
    const collectFrameTextures = (f: DirectXFrame): void => {
      for (const m of f.meshes) collectMeshTextures(m);
      for (const child of f.children) collectFrameTextures(child);
    };
    for (const m of ir.meshes) collectMeshTextures(m);
    for (const f of ir.frames) collectFrameTextures(f);
    if (uniqueTexFiles.size > 0) {
      await Promise.all(
        Array.from(uniqueTexFiles).map((texFile) =>
          options.textureLoader!.loadRelative(options.modelPath!, texFile),
        ),
      );
    }
  }

  for (const mesh of ir.meshes) {
    root.add(await buildMeshNode(mesh));
  }
  for (const frame of ir.frames) {
    root.add(await buildFrameNode(frame));
  }

  return {
    group: root,
    stats: {
      meshCount: counters.meshCount,
      vertexCount: counters.vertexCount,
      triangleCount: counters.triangleCount,
      materialCount: counters.materialCount,
      uniqueMaterialCount: counters.uniqueMaterialCount,
      loadedTextureCount: counters.loadedTextureCount,
    },
    warnings,
    dispose: () => {
      for (const g of geometries) g.dispose();
      for (const m of uniqueMaterials) m.dispose();
    },
  };
}
