export interface DirectXMaterial {
  name: string;
  /** RGBA diffuse color (0..1) */
  faceColor: [number, number, number, number];
  /** Specular power / shininess */
  power: number;
  /** RGB specular color (0..1) */
  specularColor: [number, number, number];
  /** RGB emissive color (0..1) */
  emissiveColor: [number, number, number];
  /** Relative texture path as written in TextureFilename, if any */
  textureFilename: string | null;
}

export interface DirectXVertexColor {
  index: number;
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface DirectXMesh {
  name: string;
  /** Flat array of [x0, y0, z0, x1, y1, z1, ...] in original Direct3D left-handed coords */
  vertices: number[];
  /** Polygon faces; each face is an array of vertex indices (len >= 3) */
  faces: number[][];
  /** Optional flat normals [nx0, ny0, nz0, ...] */
  normals: number[] | null;
  /** Optional per-face normal index lists parallel to `faces` */
  faceNormals: number[][] | null;
  /** Optional flat UV coordinates [u0, v0, u1, v1, ...] */
  textureCoords: number[] | null;
  /** Optional per-vertex RGBA colors from MeshVertexColors */
  vertexColors: DirectXVertexColor[] | null;
  /** Per-face material index (into `materials`) */
  faceMaterialIndices: number[];
  /** Materials referenced or defined by MeshMaterialList */
  materials: DirectXMaterial[];
}

export interface DirectXFrame {
  name: string;
  /** 16-element row-major 4x4 DirectX matrix, or null for identity */
  transform: number[] | null;
  meshes: DirectXMesh[];
  children: DirectXFrame[];
}

export interface DirectXSceneIR {
  version: string;
  floatBits: 32 | 64;
  encoding: 'utf-8' | 'shift_jis';
  /** Top-level meshes not wrapped in a Frame */
  meshes: DirectXMesh[];
  /** Top-level Frame hierarchy */
  frames: DirectXFrame[];
  /** Top-level named materials (for reference resolution) */
  materials: Record<string, DirectXMaterial>;
  /** Non-fatal parse warnings (e.g. skipped unknown templates) */
  warnings: string[];
}
