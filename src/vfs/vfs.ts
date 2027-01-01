import { unzip } from 'fflate';
import { decodeBveText, type DecodedTextResult } from './encoding.ts';
import { getExtension, normalizePath, toLookupKey } from './path.ts';

export interface VfsEntry {
  /** Normalized original-case path (forward slashes, no leading slash) */
  path: string;
  /** Lowercased lookup key */
  key: string;
  /** Extension including leading dot, lowercased (e.g. ".x") */
  ext: string;
  size: number;
  readBytes: () => Promise<Uint8Array>;
}

export interface VirtualFileSystem {
  readonly label: string;
  readonly fileCount: number;
  has(path: string): boolean;
  getEntry(path: string): VfsEntry | undefined;
  readBytes(path: string): Promise<Uint8Array>;
  readText(path: string): Promise<DecodedTextResult>;
  listFiles(): VfsEntry[];
  findByExtension(ext: string): VfsEntry[];
}

export interface ZipLoadOptions {
  /** Maximum total uncompressed bytes allowed (default 1 GiB) to guard against zip bombs. */
  maxTotalBytes?: number;
  /** Maximum number of files allowed (default 50,000). */
  maxFiles?: number;
}

const DEFAULT_MAX_ZIP_BYTES = 1024 * 1024 * 1024;
const DEFAULT_MAX_ZIP_FILES = 50_000;

export class MemoryVfs implements VirtualFileSystem {
  readonly label: string;
  private readonly entries = new Map<string, VfsEntry>();

  constructor(label: string, entries: VfsEntry[]) {
    this.label = label;
    for (const entry of entries) {
      this.entries.set(entry.key, entry);
    }
  }

  get fileCount(): number {
    return this.entries.size;
  }

  has(path: string): boolean {
    return this.entries.has(toLookupKey(path));
  }

  getEntry(path: string): VfsEntry | undefined {
    return this.entries.get(toLookupKey(path));
  }

  async readBytes(path: string): Promise<Uint8Array> {
    const entry = this.getEntry(path);
    if (!entry) {
      throw new Error(`VFS file not found: ${path}`);
    }
    return entry.readBytes();
  }

  async readText(path: string): Promise<DecodedTextResult> {
    const bytes = await this.readBytes(path);
    return decodeBveText(bytes);
  }

  listFiles(): VfsEntry[] {
    return Array.from(this.entries.values());
  }

  findByExtension(ext: string): VfsEntry[] {
    const target = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
    return this.listFiles().filter((e) => e.ext === target);
  }

  static fromMap(label: string, files: Record<string, Uint8Array | string>): MemoryVfs {
    const encoder = new TextEncoder();
    const entries: VfsEntry[] = Object.entries(files).map(([rawPath, data]) => {
      const path = normalizePath(rawPath);
      const bytes = typeof data === 'string' ? encoder.encode(data) : data;
      return {
        path,
        key: toLookupKey(path),
        ext: getExtension(path),
        size: bytes.byteLength,
        readBytes: async () => bytes,
      };
    });
    return new MemoryVfs(label, entries);
  }

  static fromFileList(files: FileList | File[], label = 'Local Folder'): MemoryVfs {
    const list = Array.from(files);
    const entries: VfsEntry[] = list.map((file) => {
      const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
      const path = normalizePath(rel);
      return {
        path,
        key: toLookupKey(path),
        ext: getExtension(path),
        size: file.size,
        readBytes: async () => new Uint8Array(await file.arrayBuffer()),
      };
    });
    return new MemoryVfs(label, entries);
  }

  static async fromDirectoryHandle(
    dirHandle: FileSystemDirectoryHandle,
    label = dirHandle.name || 'Local Directory',
  ): Promise<MemoryVfs> {
    const entries: VfsEntry[] = [];

    async function walk(handle: FileSystemDirectoryHandle, prefix: string): Promise<void> {
      const iterable = handle as unknown as {
        entries: () => AsyncIterableIterator<[string, FileSystemHandle]>;
      };
      for await (const [name, child] of iterable.entries()) {
        const current = prefix ? `${prefix}/${name}` : name;
        if (child.kind === 'directory') {
          await walk(child as FileSystemDirectoryHandle, current);
        } else {
          const fileHandle = child as FileSystemFileHandle;
          const file = await fileHandle.getFile();
          const path = normalizePath(current);
          entries.push({
            path,
            key: toLookupKey(path),
            ext: getExtension(path),
            size: file.size,
            readBytes: async () => new Uint8Array(await (await fileHandle.getFile()).arrayBuffer()),
          });
        }
      }
    }

    await walk(dirHandle, '');
    return new MemoryVfs(label, entries);
  }

  static async fromZipBytes(
    zipBytes: Uint8Array,
    label = 'ZIP Archive',
    options: ZipLoadOptions = {},
  ): Promise<MemoryVfs> {
    const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_ZIP_BYTES;
    const maxFiles = options.maxFiles ?? DEFAULT_MAX_ZIP_FILES;

    const extracted = await new Promise<Record<string, Uint8Array>>((resolve, reject) => {
      let totalSize = 0;
      let fileCount = 0;

      unzip(
        zipBytes,
        {
          filter(file) {
            if (file.name.endsWith('/')) return false;
            fileCount += 1;
            totalSize += file.originalSize;
            if (fileCount > maxFiles || totalSize > maxTotalBytes) {
              return false;
            }
            return true;
          },
        },
        (err, data) => {
          if (err) {
            reject(err);
            return;
          }
          if (fileCount > maxFiles) {
            reject(new Error(`ZIP archive exceeds maximum file limit (${maxFiles})`));
            return;
          }
          if (totalSize > maxTotalBytes) {
            reject(new Error(`ZIP archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)`));
            return;
          }
          // Verify actual inflated byte count (do not trust ZIP header originalSize alone)
          let actualBytes = 0;
          for (const chunk of Object.values(data)) {
            actualBytes += chunk.byteLength;
            if (actualBytes > maxTotalBytes) {
              reject(
                new Error(
                  `ZIP archive actual uncompressed size exceeds limit (${maxTotalBytes} bytes)`,
                ),
              );
              return;
            }
          }
          resolve(data);
        },
      );
    });

    const entries: VfsEntry[] = Object.entries(extracted).map(([rawPath, bytes]) => {
      const path = normalizePath(rawPath);
      return {
        path,
        key: toLookupKey(path),
        ext: getExtension(path),
        size: bytes.byteLength,
        readBytes: async () => bytes,
      };
    });

    return new MemoryVfs(label, entries);
  }
}
