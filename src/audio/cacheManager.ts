import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { AppDatabase } from '../db/repositories.js';
import type { CacheEntry, CacheState, Track } from '../types/music.js';
import { measureFileLoudness } from './audioFilters.js';
import type { BinaryManager } from './binaryManager.js';
import { isSpotifyTrackUrl } from './playlistUrl.js';

function isSpotifyCacheExcluded(track: Pick<Track, 'trackKey' | 'url'>): boolean {
  return track.trackKey.startsWith('sp_') || isSpotifyTrackUrl(track.url);
}

export interface AudioDownloader {
  downloadAudio(
    url: string,
    cacheDir: string,
    trackKey: string,
    onProgress?: (percent: number) => void,
  ): Promise<{ filePath: string; fileSizeBytes: number }>;
}

export interface CacheProgressEvent {
  trackKey: string;
  state: CacheState;
  progress: number;
}

interface PendingJob {
  track: Pick<Track, 'trackKey' | 'url' | 'title' | 'author' | 'durationSec' | 'thumbnail'>;
  priority: number;
}

export class CacheManager extends EventEmitter {
  private readonly pendingQueue: PendingJob[] = [];
  private readonly activeDownloads = new Map<string, Promise<CacheEntry | null>>();
  private readonly progressMap = new Map<string, { state: CacheState; progress: number }>();
  private getProtectedKeys: () => Set<string> = () => new Set();

  constructor(
    private readonly db: AppDatabase,
    private readonly cacheDir: string,
    private readonly downloader: AudioDownloader,
    private readonly binaries: BinaryManager | null = null,
  ) {
    super();
    fs.mkdirSync(this.cacheDir, { recursive: true });
    this.reconcileOnStartup();
  }

  setProtectedKeysProvider(provider: () => Set<string>): void {
    this.getProtectedKeys = provider;
  }

  /**
   * Reconciles SQLite cache metadata with actual files on disk on startup:
   * - Cleans leftover `.dl.` / `.part` temporary files
   * - Removes DB records pointing to missing files
   * - Keeps valid persistent cached files ready for instant replay
   */
  reconcileOnStartup(): void {
    const entries = this.db.listCacheEntries('recent');
    const validPaths = new Set<string>();

    for (const entry of entries) {
      if (fs.existsSync(entry.filePath)) {
        const stat = fs.statSync(entry.filePath);
        if (stat.size > 0) {
          validPaths.add(path.resolve(entry.filePath));
          if (stat.size !== entry.fileSizeBytes) {
            this.db.upsertCacheEntry({ ...entry, fileSizeBytes: stat.size });
          }
          continue;
        }
      }
      this.db.deleteCacheEntry(entry.trackKey);
    }

    // Remove stray temp files or orphan files not indexed in DB
    for (const name of fs.readdirSync(this.cacheDir)) {
      const fullPath = path.resolve(path.join(this.cacheDir, name));
      if (name.includes('.dl.') || name.endsWith('.part') || !validPaths.has(fullPath)) {
        try {
          fs.unlinkSync(fullPath);
        } catch {
          // ignore
        }
      }
    }
  }

  getCachedEntry(trackKey: string): CacheEntry | null {
    const entry = this.db.getCacheEntry(trackKey);
    if (!entry) return null;
    if (!fs.existsSync(entry.filePath)) {
      this.db.deleteCacheEntry(trackKey);
      return null;
    }
    return entry;
  }

  touchCachedEntry(trackKey: string): void {
    this.db.touchCacheEntry(trackKey, Date.now());
  }

  getTrackCacheStatus(trackKey: string): { state: CacheState; progress: number } {
    if (this.getCachedEntry(trackKey)) {
      return { state: 'cached', progress: 100 };
    }
    const live = this.progressMap.get(trackKey);
    if (live) return live;
    if (this.pendingQueue.some((j) => j.track.trackKey === trackKey)) {
      return { state: 'queued', progress: 0 };
    }
    return { state: 'idle', progress: 0 };
  }

  schedulePreCache(
    tracks: Array<Pick<Track, 'trackKey' | 'url' | 'title' | 'author' | 'durationSec' | 'thumbnail'>>,
    basePriority = 10,
  ): void {
    const globalSettings = this.db.getGlobalSettings();
    if (!globalSettings.cacheEnabled) return;

    for (let i = 0; i < tracks.length; i++) {
      const track = tracks[i];
      if (isSpotifyCacheExcluded(track)) {
        // Spotify audio caching is managed separately in data/spotify-cache/ by go-librespot
        continue;
      }
      if (this.getCachedEntry(track.trackKey)) {
        this.emitProgress(track.trackKey, 'cached', 100);
        continue;
      }
      if (this.activeDownloads.has(track.trackKey)) continue;

      const existing = this.pendingQueue.find((j) => j.track.trackKey === track.trackKey);
      const priority = basePriority + i;
      if (existing) {
        existing.priority = Math.min(existing.priority, priority);
      } else {
        this.pendingQueue.push({ track, priority });
        this.emitProgress(track.trackKey, 'queued', 0);
      }
    }

    this.pendingQueue.sort((a, b) => a.priority - b.priority);
    this.pumpQueue();
  }

  async ensureCached(
    track: Pick<Track, 'trackKey' | 'url' | 'title' | 'author' | 'durationSec' | 'thumbnail'>,
    timeoutMs = 20_000,
  ): Promise<CacheEntry | null> {
    if (isSpotifyCacheExcluded(track)) {
      return null;
    }
    const existing = this.getCachedEntry(track.trackKey);
    if (existing) {
      this.touchCachedEntry(track.trackKey);
      return existing;
    }

    const globalSettings = this.db.getGlobalSettings();
    if (!globalSettings.cacheEnabled) return null;

    let active = this.activeDownloads.get(track.trackKey);
    if (!active) {
      // Remove from pending queue and start immediately with highest priority
      const idx = this.pendingQueue.findIndex((j) => j.track.trackKey === track.trackKey);
      if (idx >= 0) this.pendingQueue.splice(idx, 1);
      active = this.startDownload(track);
    }

    if (timeoutMs <= 0) {
      return active;
    }

    return Promise.race([
      active,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ]);
  }

  private pumpQueue(): void {
    const concurrency = Math.max(1, this.db.getGlobalSettings().precacheConcurrency);
    while (this.activeDownloads.size < concurrency && this.pendingQueue.length > 0) {
      const job = this.pendingQueue.shift();
      if (!job) break;
      if (this.getCachedEntry(job.track.trackKey)) continue;
      if (this.activeDownloads.has(job.track.trackKey)) continue;
      void this.startDownload(job.track);
    }
  }

  private startDownload(
    track: Pick<Track, 'trackKey' | 'url' | 'title' | 'author' | 'durationSec' | 'thumbnail'>,
  ): Promise<CacheEntry | null> {
    const promise = (async (): Promise<CacheEntry | null> => {
      this.emitProgress(track.trackKey, 'downloading', 1);
      try {
        const result = await this.downloader.downloadAudio(
          track.url,
          this.cacheDir,
          track.trackKey,
          (pct) => this.emitProgress(track.trackKey, 'downloading', pct),
        );

        const now = Date.now();
        const entry: CacheEntry = {
          trackKey: track.trackKey,
          sourceUrl: track.url,
          title: track.title,
          author: track.author,
          durationSec: track.durationSec,
          thumbnail: track.thumbnail,
          filePath: result.filePath,
          fileSizeBytes: result.fileSizeBytes,
          loudness: null,
          lastAccessedAt: now,
          createdAt: now,
        };

        this.db.upsertCacheEntry(entry);
        this.emitProgress(track.trackKey, 'cached', 100);
        this.enforceQuota();

        // Measure EBU R128 loudness in background for high-precision 2-pass volume normalization
        if (this.binaries) {
          void this.analyzeLoudnessInBackground(entry.trackKey, entry.filePath);
        }

        return entry;
      } catch (err) {
        console.warn(`[CacheManager] 緩存失敗 (${track.title}):`, (err as Error).message);
        this.emitProgress(track.trackKey, 'failed', 0);
        return null;
      } finally {
        this.activeDownloads.delete(track.trackKey);
        this.pumpQueue();
      }
    })();

    this.activeDownloads.set(track.trackKey, promise);
    return promise;
  }

  private async analyzeLoudnessInBackground(trackKey: string, filePath: string): Promise<void> {
    if (!this.binaries || !fs.existsSync(filePath)) return;
    try {
      const ffmpeg = this.binaries.resolveFfmpeg();
      const info = await measureFileLoudness(ffmpeg, filePath);
      if (info) {
        this.db.updateCacheLoudness(trackKey, info);
      }
    } catch {
      // Non-critical; single-pass loudnorm acts as automatic fallback
    }
  }

  private emitProgress(trackKey: string, state: CacheState, progress: number): void {
    if (state === 'cached') {
      this.progressMap.delete(trackKey);
    } else {
      this.progressMap.set(trackKey, { state, progress });
    }
    this.emit('progress', { trackKey, state, progress } satisfies CacheProgressEvent);
  }

  /**
   * Enforces `cacheMaxSizeMb` via LRU eviction while strictly protecting
   * tracks that are currently playing or in any guild's queue.
   */
  enforceQuota(): number {
    const maxBytes = this.db.getGlobalSettings().cacheMaxSizeMb * 1024 * 1024;
    let totalBytes = this.db.getTotalCacheBytes();
    if (totalBytes <= maxBytes) return 0;

    const protectedKeys = this.getProtectedKeys();
    const lruEntries = this.db.listCacheEntries('lru');
    let evicted = 0;

    for (const entry of lruEntries) {
      if (totalBytes <= maxBytes) break;
      if (protectedKeys.has(entry.trackKey)) continue;
      if (this.activeDownloads.has(entry.trackKey)) continue;

      if (this.removeEntryFromDiskAndDb(entry)) {
        totalBytes -= entry.fileSizeBytes;
        evicted++;
      }
    }

    return evicted;
  }

  private removeEntryFromDiskAndDb(entry: CacheEntry): boolean {
    try {
      if (fs.existsSync(entry.filePath)) {
        fs.unlinkSync(entry.filePath);
      }
    } catch {
      return false;
    }
    this.db.deleteCacheEntry(entry.trackKey);
    this.emitProgress(entry.trackKey, 'idle', 0);
    return true;
  }

  deleteEntry(trackKey: string): boolean {
    const protectedKeys = this.getProtectedKeys();
    if (protectedKeys.has(trackKey)) {
      throw new Error('該曲目目前正在播放或位於佇列中，無法刪除緩存。');
    }
    const entry = this.db.getCacheEntry(trackKey);
    if (!entry) return false;
    return this.removeEntryFromDiskAndDb(entry);
  }

  pruneUnused(): { removedCount: number; freedBytes: number } {
    const protectedKeys = this.getProtectedKeys();
    const entries = this.db.listCacheEntries('lru');
    let removedCount = 0;
    let freedBytes = 0;

    for (const entry of entries) {
      if (protectedKeys.has(entry.trackKey)) continue;
      if (this.activeDownloads.has(entry.trackKey)) continue;
      if (this.removeEntryFromDiskAndDb(entry)) {
        removedCount++;
        freedBytes += entry.fileSizeBytes;
      }
    }
    return { removedCount, freedBytes };
  }

  getStats(): {
    totalBytes: number;
    maxBytes: number;
    fileCount: number;
    activeDownloads: number;
    pendingDownloads: number;
    entries: Array<CacheEntry & { isProtected: boolean }>;
  } {
    const protectedKeys = this.getProtectedKeys();
    const entries = this.db.listCacheEntries('recent').map((e) => ({
      ...e,
      isProtected: protectedKeys.has(e.trackKey),
    }));
    const maxBytes = this.db.getGlobalSettings().cacheMaxSizeMb * 1024 * 1024;
    const totalBytes = entries.reduce((sum, e) => sum + e.fileSizeBytes, 0);

    return {
      totalBytes,
      maxBytes,
      fileCount: entries.length,
      activeDownloads: this.activeDownloads.size,
      pendingDownloads: this.pendingQueue.length,
      entries,
    };
  }
}
