import { Unzip, UnzipInflate, UnzipPassThrough } from 'fflate';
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
  readonly warnings: string[] = [];
  private readonly entries = new Map<string, VfsEntry>();

  constructor(label: string, entries: VfsEntry[]) {
    this.label = label;
    for (const entry of entries) {
      const existing = this.entries.get(entry.key);
      if (existing && existing.path !== entry.path) {
        this.warnings.push(
          `Case-insensitive/NFC path collision in VFS: "${entry.path}" overwrote "${existing.path}"`,
        );
      }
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
      const out: Record<string, Uint8Array> = {};
      let fileCount = 0;
      let declaredBytes = 0;
      let actualBytes = 0;
      let failed = false;

      const fail = (err: Error): void => {
        if (failed) return;
        failed = true;
        reject(err);
      };

      const uz = new Unzip((file) => {
        if (failed) return;
        if (file.name.endsWith('/')) return;
        fileCount += 1;
        if (fileCount > maxFiles) {
          fail(new Error(`ZIP archive exceeds maximum file limit (${maxFiles})`));
          return;
        }
        if (typeof file.originalSize === 'number' && Number.isFinite(file.originalSize)) {
          declaredBytes += file.originalSize;
          if (declaredBytes > maxTotalBytes) {
            fail(new Error(`ZIP archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)`));
            return;
          }
        }

        const chunks: Uint8Array[] = [];
        let entryBytes = 0;
        file.ondata = (err, data, final) => {
          if (failed) return;
          if (err) {
            fail(err instanceof Error ? err : new Error(String(err)));
            return;
          }
          if (data && data.byteLength > 0) {
            actualBytes += data.byteLength;
            if (actualBytes > maxTotalBytes) {
              try {
                file.terminate();
              } catch {
                // ignore
              }
              fail(
                new Error(
                  `ZIP archive actual uncompressed size exceeds limit (${maxTotalBytes} bytes)`,
                ),
              );
              return;
            }
            chunks.push(data);
            entryBytes += data.byteLength;
          }
          if (final) {
            if (chunks.length === 1) {
              out[file.name] = chunks[0]!;
            } else {
              const merged = new Uint8Array(entryBytes);
              let off = 0;
              for (const c of chunks) {
                merged.set(c, off);
                off += c.byteLength;
              }
              out[file.name] = merged;
            }
          }
        };
        try {
          file.start();
        } catch (err) {
          fail(err instanceof Error ? err : new Error(String(err)));
        }
      });

      uz.register(UnzipPassThrough);
      uz.register(UnzipInflate);
      try {
        uz.push(zipBytes, true);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      if (!failed) {
        resolve(out);
      }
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
