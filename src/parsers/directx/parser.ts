import { decompressDirectXMszip, tokenizeDirectXBinary } from './binaryTokenizer.ts';
import { decodeDirectXBytes, tokenizeDirectX, type XToken } from './tokenizer.ts';
import type {
  DirectXFrame,
  DirectXMaterial,
  DirectXMesh,
  DirectXSceneIR,
  DirectXVertexColor,
} from './types.ts';

class TokenCursor {
  private readonly tokens: XToken[];
  private pos = 0;

  constructor(tokens: XToken[]) {
    this.tokens = tokens;
  }

  eof(): boolean {
    return this.pos >= this.tokens.length;
  }

  peek(offset = 0): XToken | undefined {
    return this.tokens[this.pos + offset];
  }

  next(): XToken | undefined {
    return this.tokens[this.pos++];
  }

  /** Consumes any sequence of `;` and `,` separators. */
  skipSeparators(): void {
    while (!this.eof()) {
      const k = this.peek()!.kind;
      if (k === 'semi' || k === 'comma') {
        this.pos += 1;
      } else {
        break;
      }
    }
  }

  /** Consumes optional leading UUID inside a data object. */
  skipOptionalUuid(): void {
    if (this.peek()?.kind === 'uuid') {
      this.pos += 1;
      this.skipSeparators();
    }
  }

  expect(kind: XToken['kind']): XToken {
    const tok = this.next();
    if (!tok || tok.kind !== kind) {
      const got = tok ? `${tok.kind}("${tok.value}") at line ${tok.line}` : 'EOF';
      throw new Error(`DirectX .x parse error: expected ${kind}, got ${got}`);
    }
    return tok;
  }

  readNumber(): number {
    this.skipSeparators();
    const tok = this.next();
    if (!tok || tok.kind !== 'number') {
      const got = tok ? `${tok.kind}("${tok.value}") at line ${tok.line}` : 'EOF';
      throw new Error(`DirectX .x parse error: expected number, got ${got}`);
    }
    this.skipSeparators();
    return tok.numValue ?? 0;
  }

  readInt(): number {
    return Math.trunc(this.readNumber());
  }

  readString(): string {
    this.skipSeparators();
    const tok = this.next();
    if (!tok || tok.kind !== 'string') {
      const got = tok ? `${tok.kind}("${tok.value}") at line ${tok.line}` : 'EOF';
      throw new Error(`DirectX .x parse error: expected string, got ${got}`);
    }
    this.skipSeparators();
    return tok.value;
  }

  /** Assumes the opening `{` has already been consumed; skips until matching `}`. */
  skipBlockBody(): void {
    let depth = 1;
    while (!this.eof() && depth > 0) {
      const tok = this.next()!;
      if (tok.kind === 'lbrace') depth += 1;
      else if (tok.kind === 'rbrace') depth -= 1;
    }
  }
}

export class DirectXParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DirectXParseError';
  }
}

/**
 * Pure TypeScript DirectX `.x` (text format) parser with zero Three.js / DOM dependencies.
 * Supports the 7 templates used across BVE 5/6 routes (Mesh, MeshNormals, MeshTextureCoords,
 * MeshMaterialList, Material, TextureFilename, MeshVertexColors) plus Frame / FrameTransformMatrix.
 */
export function parseDirectX(input: Uint8Array | string): DirectXSceneIR {
  return parseDirectXText(input);
}

export function parseDirectXText(input: Uint8Array | string): DirectXSceneIR {
  let encoding: 'utf-8' | 'shift_jis' = 'utf-8';
  let headerStr: string;
  let rawBytes: Uint8Array | null = null;
  let bomOffset = 0;

  if (typeof input === 'string') {
    const clean = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
    headerStr = clean.slice(0, 16);
  } else {
    rawBytes = input;
    if (input.length >= 3 && input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf) {
      bomOffset = 3;
    }
    const hdrSlice = input.subarray(bomOffset, bomOffset + 16);
    headerStr = new TextDecoder('ascii').decode(hdrSlice);
  }

  if (headerStr.length < 16 || headerStr.slice(0, 4) !== 'xof ') {
    throw new DirectXParseError('Invalid DirectX .x header (missing "xof " signature).');
  }

  const version = headerStr.slice(4, 8);
  const formatRaw = headerStr.slice(8, 12).trim().toLowerCase();
  const floatRaw = headerStr.slice(12, 16).trim();
  const floatBits: 32 | 64 = floatRaw === '0064' ? 64 : 32;

  const warnings: string[] = [];
  let tokens: XToken[];
  if (formatRaw === 'txt') {
    if (typeof input === 'string') {
      const clean = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
      tokens = tokenizeDirectX(clean.slice(16));
    } else {
      const decoded = decodeDirectXBytes(rawBytes!.subarray(bomOffset + 16));
      encoding = decoded.encoding;
      tokens = tokenizeDirectX(decoded.text);
    }
  } else if (formatRaw === 'bin') {
    if (!rawBytes) {
      throw new DirectXParseError('Binary DirectX .x requires Uint8Array input.');
    }
    tokens = tokenizeDirectXBinary(rawBytes.subarray(bomOffset + 16), floatBits, warnings);
  } else if (formatRaw === 'tzip') {
    if (!rawBytes) {
      throw new DirectXParseError('Compressed DirectX .x (tzip) requires Uint8Array input.');
    }
    const decompressed = decompressDirectXMszip(rawBytes.subarray(bomOffset + 16));
    const decoded = decodeDirectXBytes(decompressed);
    encoding = decoded.encoding;
    tokens = tokenizeDirectX(decoded.text);
  } else if (formatRaw === 'bzip') {
    if (!rawBytes) {
      throw new DirectXParseError('Compressed DirectX .x (bzip) requires Uint8Array input.');
    }
    const decompressed = decompressDirectXMszip(rawBytes.subarray(bomOffset + 16));
    tokens = tokenizeDirectXBinary(decompressed, floatBits, warnings);
  } else {
    throw new DirectXParseError(`Unsupported DirectX .x format "${formatRaw}".`);
  }

  const cursor = new TokenCursor(tokens);
  const warnedUnknown = new Set<string>();
  const topMeshes: DirectXMesh[] = [];
  const topFrames: DirectXFrame[] = [];
  const materialsByName: Record<string, DirectXMaterial> = {};
  const materialsByLower = new Map<string, DirectXMaterial>();

  function warnUnknown(templateName: string): void {
    const key = templateName.toLowerCase();
    if (!warnedUnknown.has(key)) {
      warnedUnknown.add(key);
      warnings.push(`Skipped unsupported template: ${templateName}`);
    }
  }

  function registerMaterial(mat: DirectXMaterial): void {
    if (!mat.name) return;
    materialsByName[mat.name] = mat;
    materialsByLower.set(mat.name.toLowerCase(), mat);
  }

  function lookupMaterial(refName: string): DirectXMaterial | undefined {
    return materialsByName[refName] ?? materialsByLower.get(refName.toLowerCase());
  }

  function readOptionalNameAndOpenBrace(): string {
    let name = '';
    if (cursor.peek()?.kind === 'ident') {
      name = cursor.next()!.value;
    }
    cursor.expect('lbrace');
    cursor.skipOptionalUuid();
    return name;
  }

  function parseTextureFilename(): string {
    readOptionalNameAndOpenBrace();
    let filename = '';
    if (cursor.peek()?.kind === 'string') {
      filename = cursor.readString();
    }
    cursor.skipBlockBody();
    return filename;
  }

  function parseMaterial(): DirectXMaterial {
    const name = readOptionalNameAndOpenBrace();

    const r = cursor.readNumber();
    const g = cursor.readNumber();
    const b = cursor.readNumber();
    const a = cursor.readNumber();
    const power = cursor.readNumber();
    const sr = cursor.readNumber();
    const sg = cursor.readNumber();
    const sb = cursor.readNumber();
    const er = cursor.readNumber();
    const eg = cursor.readNumber();
    const eb = cursor.readNumber();

    let textureFilename: string | null = null;

    while (!cursor.eof()) {
      cursor.skipSeparators();
      const next = cursor.peek();
      if (!next) break;
      if (next.kind === 'rbrace') {
        cursor.next();
        break;
      }
      if (next.kind === 'ident') {
        const subType = cursor.next()!.value;
        const lower = subType.toLowerCase();
        if (lower === 'texturefilename') {
          const parsedTex = parseTextureFilename();
          if (parsedTex) textureFilename = parsedTex;
        } else {
          readOptionalNameAndOpenBrace();
          cursor.skipBlockBody();
          warnUnknown(subType);
        }
      } else {
        cursor.next();
      }
    }

    return {
      name,
      faceColor: [r, g, b, a],
      power,
      specularColor: [sr, sg, sb],
      emissiveColor: [er, eg, eb],
      textureFilename,
    };
  }

  function parseMeshNormals(): { normals: number[]; faceNormals: number[][] } {
    readOptionalNameAndOpenBrace();

    const nNormals = cursor.readInt();
    const normals: number[] = new Array(Math.max(0, nNormals * 3));
    for (let i = 0; i < nNormals; i++) {
      normals[i * 3] = cursor.readNumber();
      normals[i * 3 + 1] = cursor.readNumber();
      normals[i * 3 + 2] = cursor.readNumber();
    }

    const nFaceNormals = cursor.readInt();
    const faceNormals: number[][] = [];
    for (let f = 0; f < nFaceNormals; f++) {
      const count = cursor.readInt();
      const indices: number[] = new Array(Math.max(0, count));
      for (let k = 0; k < count; k++) {
        indices[k] = cursor.readInt();
      }
      faceNormals.push(indices);
    }

    cursor.skipBlockBody();
    return { normals, faceNormals };
  }

  function parseMeshTextureCoords(): number[] {
    readOptionalNameAndOpenBrace();

    const nCoords = cursor.readInt();
    const coords: number[] = new Array(Math.max(0, nCoords * 2));
    for (let i = 0; i < nCoords; i++) {
      coords[i * 2] = cursor.readNumber();
      coords[i * 2 + 1] = cursor.readNumber();
    }

    cursor.skipBlockBody();
    return coords;
  }

  function parseMeshVertexColors(): DirectXVertexColor[] {
    readOptionalNameAndOpenBrace();

    const nColors = cursor.readInt();
    const colors: DirectXVertexColor[] = [];
    for (let i = 0; i < nColors; i++) {
      const index = cursor.readInt();
      const r = cursor.readNumber();
      const g = cursor.readNumber();
      const b = cursor.readNumber();
      const a = cursor.readNumber();
      colors.push({ index, r, g, b, a });
    }

    cursor.skipBlockBody();
    return colors;
  }

  function parseMeshMaterialList(): { faceMaterialIndices: number[]; materials: DirectXMaterial[] } {
    readOptionalNameAndOpenBrace();

    const nMaterials = cursor.readInt();
    const nFaceIndexes = cursor.readInt();
    const faceMaterialIndices: number[] = new Array(Math.max(0, nFaceIndexes));
    for (let i = 0; i < nFaceIndexes; i++) {
      faceMaterialIndices[i] = cursor.readInt();
    }

    const materials: DirectXMaterial[] = [];

    while (!cursor.eof()) {
      cursor.skipSeparators();
      const next = cursor.peek();
      if (!next) break;
      if (next.kind === 'rbrace') {
        cursor.next();
        break;
      }

      if (next.kind === 'ident') {
        const subType = cursor.next()!.value;
        if (subType.toLowerCase() === 'material') {
          const mat = parseMaterial();
          registerMaterial(mat);
          materials.push(mat);
        } else {
          readOptionalNameAndOpenBrace();
          cursor.skipBlockBody();
          warnUnknown(subType);
        }
      } else if (next.kind === 'lbrace') {
        // Material reference: { SomeMaterialName }
        cursor.next();
        const refTok = cursor.peek();
        let refName = '';
        if (refTok && refTok.kind === 'ident') {
          refName = cursor.next()!.value;
        }
        cursor.skipBlockBody();

        const resolved = refName ? lookupMaterial(refName) : undefined;
        if (resolved) {
          materials.push(resolved);
        } else {
          warnings.push(`Unresolved Material reference: { ${refName || '?'} }`);
          materials.push({
            name: refName || `fallback_${materials.length}`,
            faceColor: [0.8, 0.8, 0.8, 1],
            power: 0,
            specularColor: [0, 0, 0],
            emissiveColor: [0, 0, 0],
            textureFilename: null,
          });
        }
      } else {
        cursor.next();
      }
    }

    if (nMaterials > 0 && materials.length === 0) {
      warnings.push('MeshMaterialList declared materials but contained none.');
    }

    return { faceMaterialIndices, materials };
  }

  function parseMesh(): DirectXMesh {
    const name = readOptionalNameAndOpenBrace();

    const nVertices = cursor.readInt();
    const vertices: number[] = new Array(Math.max(0, nVertices * 3));
    for (let i = 0; i < nVertices; i++) {
      vertices[i * 3] = cursor.readNumber();
      vertices[i * 3 + 1] = cursor.readNumber();
      vertices[i * 3 + 2] = cursor.readNumber();
    }

    const nFaces = cursor.readInt();
    const faces: number[][] = [];
    for (let f = 0; f < nFaces; f++) {
      const count = cursor.readInt();
      const indices: number[] = new Array(Math.max(0, count));
      for (let k = 0; k < count; k++) {
        indices[k] = cursor.readInt();
      }
      faces.push(indices);
    }

    let normals: number[] | null = null;
    let faceNormals: number[][] | null = null;
    let textureCoords: number[] | null = null;
    let vertexColors: DirectXVertexColor[] | null = null;
    let faceMaterialIndices: number[] = [];
    let materials: DirectXMaterial[] = [];

    while (!cursor.eof()) {
      cursor.skipSeparators();
      const next = cursor.peek();
      if (!next) break;
      if (next.kind === 'rbrace') {
        cursor.next();
        break;
      }

      if (next.kind === 'ident') {
        const subType = cursor.next()!.value;
        const lower = subType.toLowerCase();
        if (lower === 'meshnormals') {
          const parsedNormals = parseMeshNormals();
          normals = parsedNormals.normals;
          faceNormals = parsedNormals.faceNormals;
        } else if (lower === 'meshtexturecoords') {
          textureCoords = parseMeshTextureCoords();
        } else if (lower === 'meshvertexcolors') {
          vertexColors = parseMeshVertexColors();
        } else if (lower === 'meshmateriallist') {
          const parsedMats = parseMeshMaterialList();
          faceMaterialIndices = parsedMats.faceMaterialIndices;
          materials = parsedMats.materials;
        } else {
          readOptionalNameAndOpenBrace();
          cursor.skipBlockBody();
          warnUnknown(subType);
        }
      } else {
        cursor.next();
      }
    }

    return {
      name,
      vertices,
      faces,
      normals,
      faceNormals,
      textureCoords,
      vertexColors,
      faceMaterialIndices,
      materials,
    };
  }

  function parseFrameTransformMatrix(): number[] {
    readOptionalNameAndOpenBrace();
    const matrix: number[] = new Array(16);
    for (let i = 0; i < 16; i++) {
      matrix[i] = cursor.readNumber();
    }
    cursor.skipBlockBody();
    return matrix;
  }

  function parseFrame(): DirectXFrame {
    const name = readOptionalNameAndOpenBrace();
    let transform: number[] | null = null;
    const meshes: DirectXMesh[] = [];
    const children: DirectXFrame[] = [];

    while (!cursor.eof()) {
      cursor.skipSeparators();
      const next = cursor.peek();
      if (!next) break;
      if (next.kind === 'rbrace') {
        cursor.next();
        break;
      }

      if (next.kind === 'ident') {
        const subType = cursor.next()!.value;
        const lower = subType.toLowerCase();
        if (lower === 'frametransformmatrix') {
          transform = parseFrameTransformMatrix();
        } else if (lower === 'mesh') {
          meshes.push(parseMesh());
        } else if (lower === 'frame') {
          children.push(parseFrame());
        } else {
          readOptionalNameAndOpenBrace();
          cursor.skipBlockBody();
          warnUnknown(subType);
        }
      } else {
        cursor.next();
      }
    }

    return { name, transform, meshes, children };
  }

  // Top-level loop
  while (!cursor.eof()) {
    cursor.skipSeparators();
    const tok = cursor.peek();
    if (!tok) break;

    if (tok.kind === 'ident') {
      const typeName = cursor.next()!.value;
      const lower = typeName.toLowerCase();

      if (lower === 'template' || lower === 'header') {
        readOptionalNameAndOpenBrace();
        cursor.skipBlockBody();
      } else if (lower === 'material') {
        const mat = parseMaterial();
        registerMaterial(mat);
      } else if (lower === 'mesh') {
        topMeshes.push(parseMesh());
      } else if (lower === 'frame') {
        topFrames.push(parseFrame());
      } else {
        // Unknown top-level block (e.g. AnimationSet, AnimTicksPerSecond)
        readOptionalNameAndOpenBrace();
        cursor.skipBlockBody();
        warnUnknown(typeName);
      }
    } else {
      cursor.next();
    }
  }

  return {
    version,
    floatBits,
    encoding,
    meshes: topMeshes,
    frames: topFrames,
    materials: materialsByName,
    warnings,
  };
}
