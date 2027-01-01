import type { VirtualFileSystem } from '../vfs/index.ts';

interface CacheEntry {
  buffer: AudioBuffer | null;
  bytes: number;
}

export interface AudioCacheStats {
  entries: number;
  bytes: number;
  maxBytes: number;
  evictions: number;
}

/**
 * Memory-bounded LRU cache for decoded Web Audio `AudioBuffer` objects loaded from a `VirtualFileSystem`.
 * Prevents unbounded RAM growth on routes with hundreds of WAV files.
 */
export class AudioBufferLruCache {
  private readonly maxBytes: number;
  private readonly maxEntries: number;
  private readonly map = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<AudioBuffer | null>>();
  private readonly vfsIds = new WeakMap<VirtualFileSystem, number>();
  private nextVfsId = 1;
  private clearGen = 0;
  private totalBytes = 0;
  private evictions = 0;

  private getScopedKey(vfs: VirtualFileSystem, vfsPath: string): string {
    let id = this.vfsIds.get(vfs);
    if (id === undefined) {
      id = this.nextVfsId++;
      this.vfsIds.set(vfs, id);
    }
    return `vfs#${id}:${vfsPath.toLowerCase()}`;
  }

  constructor(maxBytes = 48 * 1024 * 1024, maxEntries = 64) {
    this.maxBytes = Math.max(1024 * 1024, maxBytes);
    this.maxEntries = Math.max(4, maxEntries);
  }

  getStats(): AudioCacheStats {
    return {
      entries: this.map.size,
      bytes: this.totalBytes,
      maxBytes: this.maxBytes,
      evictions: this.evictions,
    };
  }

  /** Inserts an already-decoded buffer (or null sentinel) and enforces LRU limits. */
  put(key: string, buffer: AudioBuffer | null, customBytes?: number): void {
    const normKey = key.toLowerCase();
    const existing = this.map.get(normKey);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.map.delete(normKey);
    }

    const bytes =
      customBytes ??
      (buffer ? buffer.length * Math.max(1, buffer.numberOfChannels) * 4 : 0);

    this.map.set(normKey, { buffer, bytes });
    this.totalBytes += bytes;
    this.evictIfNeeded();
  }

  /** Returns a cached entry (refreshing recency), or `undefined` on cache miss. */
  getSync(key: string): AudioBuffer | null | undefined {
    const normKey = key.toLowerCase();
    const entry = this.map.get(normKey);
    if (!entry) return undefined;
    // Refresh LRU order
    this.map.delete(normKey);
    this.map.set(normKey, entry);
    return entry.buffer;
  }

  /** Fetches and decodes an audio file from `vfs` via `ctx.decodeAudioData`, with deduplication. */
  async getOrLoad(
    ctx: AudioContext,
    vfs: VirtualFileSystem,
    vfsPath: string,
  ): Promise<AudioBuffer | null> {
    const scopedKey = this.getScopedKey(vfs, vfsPath);
    const cached = this.getSync(scopedKey);
    if (cached !== undefined) return cached;

    const pending = this.inflight.get(scopedKey);
    if (pending) return pending;

    if (!vfs.has(vfsPath)) {
      this.put(scopedKey, null, 0);
      return null;
    }

    const gen = this.clearGen;
    const task = (async (): Promise<AudioBuffer | null> => {
      try {
        const bytes = await vfs.readBytes(vfsPath);
        const copy = bytes.slice().buffer;
        const decoded = await ctx.decodeAudioData(copy);
        if (this.clearGen === gen) {
          this.put(scopedKey, decoded);
        }
        return decoded;
      } catch {
        if (this.clearGen === gen) {
          this.put(scopedKey, null, 0);
        }
        return null;
      } finally {
        if (this.clearGen === gen) {
          this.inflight.delete(scopedKey);
        }
      }
    })();

    this.inflight.set(scopedKey, task);
    return task;
  }

  private evictIfNeeded(): void {
    while (
      this.map.size > 1 &&
      (this.totalBytes > this.maxBytes || this.map.size > this.maxEntries)
    ) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey);
      this.map.delete(oldestKey);
      if (oldest) this.totalBytes -= oldest.bytes;
      this.evictions += 1;
    }
  }

  clear(): void {
    this.clearGen += 1;
    this.map.clear();
    this.inflight.clear();
    this.totalBytes = 0;
  }
}
