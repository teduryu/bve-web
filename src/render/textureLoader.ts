import * as THREE from 'three';
import { DDSLoader } from 'three/examples/jsm/loaders/DDSLoader.js';
import { getExtension, resolveRelativePath, type VirtualFileSystem } from '../vfs/index.ts';

export interface TextureLoadResult {
  texture: THREE.Texture | null;
  resolvedPath: string;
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
 * with per-path caching and proper disposal.
 */
export class VfsTextureLoader {
  private readonly vfs: VirtualFileSystem;
  private readonly ddsLoader = new DDSLoader();
  private readonly cache = new Map<string, Promise<TextureLoadResult>>();
  private readonly ownedTextures = new Set<THREE.Texture>();

  constructor(vfs: VirtualFileSystem) {
    this.vfs = vfs;
  }

  loadRelative(baseModelPath: string, textureFilename: string): Promise<TextureLoadResult> {
    const resolvedPath = resolveRelativePath(baseModelPath, textureFilename);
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
        this.ownedTextures.add(tex);
        return { texture: tex, resolvedPath };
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
      const tex = new THREE.Texture(image);
      // DirectX .x UV origin is top-left (v=0 at top), matching flipY = false
      tex.flipY = false;
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.RepeatWrapping;
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.needsUpdate = true;
      this.ownedTextures.add(tex);
      return { texture: tex, resolvedPath };
    } catch (err) {
      return {
        texture: null,
        resolvedPath,
        warning: `Failed to decode texture ${resolvedPath}: ${(err as Error).message}`,
      };
    }
  }

  dispose(): void {
    for (const tex of this.ownedTextures) {
      tex.dispose();
    }
    this.ownedTextures.clear();
    this.cache.clear();
  }
}
