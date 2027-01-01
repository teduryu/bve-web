import * as THREE from 'three';
import { DDSLoader } from 'three/examples/jsm/loaders/DDSLoader.js';
import { getExtension, resolveRelativePath, type VirtualFileSystem } from '../vfs/index.ts';

export type TextureAlphaMode = 'opaque' | 'cutout' | 'blend';

export interface TextureLoadResult {
  texture: THREE.Texture | null;
  resolvedPath: string;
  alphaMode?: TextureAlphaMode;
  warning?: string;
}

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.bmp': 'image/bmp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

/**
 * Classifies RGBA pixel data into `'opaque'`, `'cutout'` (binary alpha mask),
 * or `'blend'` (smooth semi-transparency).
 */
export function classifyTextureAlpha(rgba: Uint8ClampedArray): TextureAlphaMode {
  const totalPixels = Math.floor(rgba.length / 4);
  if (totalPixels <= 0) return 'opaque';
  const semiThreshold = Math.max(8, Math.ceil(totalPixels * 0.02));
  let hasTransparent = false;
  let semiCount = 0;
  for (let i = 3; i < rgba.length; i += 4) {
    const a = rgba[i]!;
    if (a < 250) {
      hasTransparent = true;
      if (a > 10 && a < 245) {
        semiCount += 1;
        if (semiCount >= semiThreshold) return 'blend';
      }
    }
  }
  return hasTransparent ? 'cutout' : 'opaque';
}

function detectImageAlphaMode(image: HTMLImageElement | ImageBitmap, ext: string): TextureAlphaMode {
  if (ext === '.jpg' || ext === '.jpeg') return 'opaque';
  if (typeof document === 'undefined') return 'opaque';
  const w = image instanceof ImageBitmap ? image.width : image.naturalWidth || image.width;
  const h = image instanceof ImageBitmap ? image.height : image.naturalHeight || image.height;
  if (w <= 0 || h <= 0) return 'opaque';

  try {
    // Sample up to 256x256 so thin cutout slits (catenary/fences) are not skipped
    const sw = Math.min(256, w);
    const sh = Math.min(256, h);
    const canvas = document.createElement('canvas');
    canvas.width = sw;
    canvas.height = sh;
    const ctx = canvas.getContext('2d');
    if (!ctx) return 'opaque';
    // Disable bilinear smoothing so binary cutout edges (a=0/255) are not blurred into semi-transparent pixels
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(image, 0, 0, sw, sh);
    const data = ctx.getImageData(0, 0, sw, sh).data;
    return classifyTextureAlpha(data);
  } catch {
    return 'opaque';
  }
}

function decodeImageBlob(blob: Blob): Promise<HTMLImageElement | ImageBitmap> {
  if (typeof createImageBitmap === 'function') {
    return createImageBitmap(blob);
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Failed to decode image blob'));
    };
    img.src = url;
  });
}

/**
 * Loads PNG/BMP/JPG/GIF/WEBP and DDS textures from a VirtualFileSystem,
 * with per-path caching, alpha classification, and proper disposal.
 */
export class VfsTextureLoader {
  private readonly vfs: VirtualFileSystem;
  private readonly ddsLoader = new DDSLoader();
  private readonly cache = new Map<string, Promise<TextureLoadResult>>();
  private readonly ownedTextures = new Set<THREE.Texture>();
  private readonly ownedBitmaps = new Set<ImageBitmap>();
  private disposed = false;

  constructor(vfs: VirtualFileSystem) {
    this.vfs = vfs;
  }

  loadRelative(baseModelPath: string, textureFilename: string): Promise<TextureLoadResult> {
    const resolvedPath = resolveRelativePath(baseModelPath, textureFilename);
    if (this.disposed) {
      return Promise.resolve({ texture: null, resolvedPath });
    }
    const key = resolvedPath.toLowerCase();
    const existing = this.cache.get(key);
    if (existing) return existing;

    const promise = this.loadInternal(resolvedPath);
    this.cache.set(key, promise);
    return promise;
  }

  private async loadInternal(resolvedPath: string): Promise<TextureLoadResult> {
    if (!this.vfs.has(resolvedPath)) {
      return {
        texture: null,
        resolvedPath,
        warning: `Texture not found in VFS: ${resolvedPath}`,
      };
    }

    const ext = getExtension(resolvedPath);

    try {
      const bytes = await this.vfs.readBytes(resolvedPath);
      if (this.disposed) return { texture: null, resolvedPath };

      if (ext === '.dds') {
        const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        const parsed = this.ddsLoader.parse(buffer, true);
        if (!parsed.mipmaps || parsed.mipmaps.length === 0) {
          return {
            texture: null,
            resolvedPath,
            warning: `Unsupported or empty DDS texture: ${resolvedPath}`,
          };
        }
        const tex = new THREE.CompressedTexture(
          parsed.mipmaps as THREE.CompressedTextureMipmap[],
          parsed.width,
          parsed.height,
          parsed.format as THREE.CompressedPixelFormat,
        );
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.RepeatWrapping;
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.minFilter = parsed.mipmapCount > 1 ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.needsUpdate = true;
        if (this.disposed) {
          tex.dispose();
          return { texture: null, resolvedPath };
        }
        this.ownedTextures.add(tex);
        // DXT3/DXT5 carry smooth alpha channels; RGBA DXT1 carries 1-bit cutout alpha
        const alphaMode: TextureAlphaMode =
          parsed.format === THREE.RGBA_S3TC_DXT3_Format ||
          parsed.format === THREE.RGBA_S3TC_DXT5_Format
            ? 'blend'
            : parsed.format === THREE.RGBA_S3TC_DXT1_Format
              ? 'cutout'
              : 'opaque';
        return {
          texture: tex,
          resolvedPath,
          alphaMode,
        };
      }

      const mime = MIME_BY_EXT[ext];
      if (!mime) {
        return {
          texture: null,
          resolvedPath,
          warning: `Unsupported texture format (${ext || 'unknown'}): ${resolvedPath}`,
        };
      }

      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const blob = new Blob([copy], { type: mime });
      const image = await decodeImageBlob(blob);
      if (this.disposed) {
        if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) {
          image.close();
        }
        return { texture: null, resolvedPath };
      }
      if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) {
        this.ownedBitmaps.add(image);
      }
      const alphaMode = detectImageAlphaMode(image, ext);
      const tex = new THREE.Texture(image);
      // DirectX .x UV origin is top-left (v=0 at top), matching flipY = false
      tex.flipY = false;
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.RepeatWrapping;
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.needsUpdate = true;
      this.ownedTextures.add(tex);
      return { texture: tex, resolvedPath, alphaMode };
    } catch (err) {
      return {
        texture: null,
        resolvedPath,
        warning: `Failed to decode texture ${resolvedPath}: ${(err as Error).message}`,
      };
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const tex of this.ownedTextures) {
      tex.dispose();
    }
    this.ownedTextures.clear();
    for (const bmp of this.ownedBitmaps) {
      try {
        bmp.close();
      } catch {
        // ignore
      }
    }
    this.ownedBitmaps.clear();
    this.cache.clear();
  }
}
