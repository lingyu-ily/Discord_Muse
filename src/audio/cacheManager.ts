import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { AppDatabase } from '../db/repositories.js';
import type {
  CacheBucket,
  CacheEntry,
  CacheState,
  SpotifyCacheStats,
  Track,
} from '../types/music.js';
import { measureFileLoudness } from './audioFilters.js';
import type { BinaryManager } from './binaryManager.js';
import { isSpotifyTrackUrl } from './playlistUrl.js';
import { isInvalidCachedSpotifyOgg } from './spotifyAudioEngine.js';

export function isSpotifyCacheTrack(track: Pick<Track, 'trackKey' | 'url'>): boolean {
  return track.trackKey.startsWith('sp_') || isSpotifyTrackUrl(track.url);
}

const MAX_SPOTIFY_PRECACHE_WINDOW = 2;
const MAX_STATUS_MAP_ENTRIES = 200;

export interface AudioDownloader {
  downloadAudio(
    url: string,
    cacheDir: string,
    trackKey: string,
    onProgress?: (percent: number) => void,
  ): Promise<{ filePath: string; fileSizeBytes: number }>;
  getPreCacheCooldownRemainingMs?: () => number;
}

export interface SpotifyCacheBucketOptions {
  cacheDir: string;
  downloader: AudioDownloader | null;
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
  private readonly pendingQueues: Record<CacheBucket, PendingJob[]> = {
    youtube: [],
    spotify: [],
  };
  private readonly activeDownloads: Record<CacheBucket, Map<string, Promise<CacheEntry | null>>> = {
    youtube: new Map(),
    spotify: new Map(),
  };
  private readonly progressMap = new Map<string, { state: CacheState; progress: number }>();
  private readonly lastErrorMap = new Map<string, string>();
  private readonly ephemeralKeys = new Set<string>();
  private readonly loudnessQueue: Array<{ trackKey: string; filePath: string }> = [];
  private loudnessRunning = false;
  private spotifyCooldownTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly spotifyCacheDir: string | null;
  private readonly spotifyDownloader: AudioDownloader | null;
  private getProtectedKeys: () => Set<string> = () => new Set();

  constructor(
    private readonly db: AppDatabase,
    private readonly cacheDir: string,
    private readonly downloader: AudioDownloader,
    private readonly binaries: BinaryManager | null = null,
    spotifyOptions?: SpotifyCacheBucketOptions,
  ) {
    super();
    this.spotifyCacheDir = spotifyOptions?.cacheDir ?? null;
    this.spotifyDownloader = spotifyOptions?.downloader ?? null;
    fs.mkdirSync(this.cacheDir, { recursive: true });
    if (this.spotifyCacheDir) {
      fs.mkdirSync(this.spotifyCacheDir, { recursive: true });
    }
    this.reconcileOnStartup();
  }

  setProtectedKeysProvider(provider: () => Set<string>): void {
    this.getProtectedKeys = provider;
  }

  private resolveBucket(track: Pick<Track, 'trackKey' | 'url'>): CacheBucket {
    return isSpotifyCacheTrack(track) ? 'spotify' : 'youtube';
  }

  private getBucketDir(bucket: CacheBucket): string | null {
    return bucket === 'spotify' ? this.spotifyCacheDir : this.cacheDir;
  }

  private getBucketDownloader(bucket: CacheBucket): AudioDownloader | null {
    return bucket === 'spotify' ? this.spotifyDownloader : this.downloader;
  }

  private isBucketEnabled(bucket: CacheBucket): boolean {
    const globalSettings = this.db.getGlobalSettings();
    return bucket === 'spotify' ? globalSettings.spotifyCacheEnabled : globalSettings.cacheEnabled;
  }

  private getBucketMaxBytes(bucket: CacheBucket): number {
    const globalSettings = this.db.getGlobalSettings();
    const mb =
      bucket === 'spotify' ? globalSettings.spotifyCacheMaxSizeMb : globalSettings.cacheMaxSizeMb;
    return mb * 1024 * 1024;
  }

  private getBucketConcurrency(bucket: CacheBucket): number {
    if (bucket === 'spotify') {
      // Strictly serialize Spotify downloads to prevent AudioKey rate limiting
      return 1;
    }
    return Math.max(1, this.db.getGlobalSettings().precacheConcurrency);
  }

  private cleanupOrphansInDir(dir: string, validPaths: Set<string>, removeEmptySubdirs = false): void {
    if (!fs.existsSync(dir)) return;
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const item of items) {
      const fullPath = path.resolve(path.join(dir, item.name));
      if (item.isDirectory()) {
        this.cleanupOrphansInDir(fullPath, validPaths, true);
        if (removeEmptySubdirs) {
          try {
            if (fs.readdirSync(fullPath).length === 0) {
              fs.rmdirSync(fullPath);
            }
          } catch {
            // ignore
          }
        }
      } else if (item.isFile()) {
        if (item.name.includes('.dl.') || item.name.endsWith('.part') || !validPaths.has(fullPath)) {
          try {
            fs.unlinkSync(fullPath);
          } catch {
            // ignore
          }
        }
      }
    }
  }

  /**
   * Reconciles SQLite cache metadata with actual files on disk on startup across both buckets:
   * - Cleans leftover `.dl.` / `.part` temporary files
   * - Removes legacy unindexed files (including old go-librespot encrypted cache chunks)
   * - Removes DB records pointing to missing files
   * - Keeps valid persistent cached files ready for instant replay
   */
  reconcileOnStartup(): void {
    const entries = this.db.listCacheEntries('recent');
    const validPaths = new Set<string>();

    for (const entry of entries) {
      if (fs.existsSync(entry.filePath)) {
        const stat = fs.statSync(entry.filePath);
        const isBadSpotifyOgg =
          (entry.cacheBucket === 'spotify' || entry.trackKey.startsWith('sp_')) &&
          isInvalidCachedSpotifyOgg(entry.filePath);
        if (stat.size > 0 && !isBadSpotifyOgg) {
          validPaths.add(path.resolve(entry.filePath));
          if (stat.size !== entry.fileSizeBytes) {
            this.db.upsertCacheEntry({ ...entry, fileSizeBytes: stat.size });
          }
          continue;
        }
        if (isBadSpotifyOgg) {
          try {
            fs.unlinkSync(entry.filePath);
          } catch {
            // ignore
          }
        }
      }
      this.db.deleteCacheEntry(entry.trackKey);
    }

    this.cleanupOrphansInDir(this.cacheDir, validPaths, false);
    if (this.spotifyCacheDir) {
      this.cleanupOrphansInDir(this.spotifyCacheDir, validPaths, true);
    }
  }

  getCachedEntry(trackKey: string): CacheEntry | null {
    const entry = this.db.getCacheEntry(trackKey);
    if (!entry) return null;
    if (!fs.existsSync(entry.filePath)) {
      this.db.deleteCacheEntry(trackKey);
      return null;
    }
    if (
      (entry.cacheBucket === 'spotify' || entry.trackKey.startsWith('sp_')) &&
      isInvalidCachedSpotifyOgg(entry.filePath)
    ) {
      try {
        fs.unlinkSync(entry.filePath);
      } catch {
        // ignore
      }
      this.db.deleteCacheEntry(trackKey);
      return null;
    }
    return entry;
  }

  touchCachedEntry(trackKey: string): void {
    this.db.touchCacheEntry(trackKey, Date.now());
  }

  getLastError(trackKey: string): string | null {
    return this.lastErrorMap.get(trackKey) ?? null;
  }

  getTrackCacheStatus(trackKey: string): { state: CacheState; progress: number } {
    if (this.getCachedEntry(trackKey)) {
      return { state: 'cached', progress: 100 };
    }
    const live = this.progressMap.get(trackKey);
    if (live) return live;
    if (
      this.pendingQueues.youtube.some((j) => j.track.trackKey === trackKey) ||
      this.pendingQueues.spotify.some((j) => j.track.trackKey === trackKey)
    ) {
      return { state: 'queued', progress: 0 };
    }
    return { state: 'idle', progress: 0 };
  }

  getSpotifyQueueCounts(): { activeDownloads: number; pendingDownloads: number } {
    return {
      activeDownloads: this.activeDownloads.spotify.size,
      pendingDownloads: this.pendingQueues.spotify.length,
    };
  }

  schedulePreCache(
    tracks: Array<Pick<Track, 'trackKey' | 'url' | 'title' | 'author' | 'durationSec' | 'thumbnail'>>,
    basePriority = 10,
  ): void {
    const touchedBuckets = new Set<CacheBucket>();

    for (let i = 0; i < tracks.length; i++) {
      const track = tracks[i];
      const bucket = this.resolveBucket(track);
      if (!this.isBucketEnabled(bucket)) continue;
      const downloader = this.getBucketDownloader(bucket);
      if (!this.getBucketDir(bucket) || !downloader) continue;

      if (this.getCachedEntry(track.trackKey)) {
        this.ephemeralKeys.delete(track.trackKey);
        this.emitProgress(track.trackKey, 'cached', 100);
        continue;
      }
      if (this.activeDownloads[bucket].has(track.trackKey)) continue;

      const queue = this.pendingQueues[bucket];
      const existing = queue.find((j) => j.track.trackKey === track.trackKey);
      const priority = basePriority + i;
      if (existing) {
        existing.priority = Math.min(existing.priority, priority);
        touchedBuckets.add(bucket);
        continue;
      }

      if (bucket === 'spotify') {
        // Keep only a small lookahead window for Spotify so pasting large playlists never floods AudioKey
        const totalInFlight = this.activeDownloads.spotify.size + queue.length;
        if (totalInFlight >= MAX_SPOTIFY_PRECACHE_WINDOW) {
          queue.sort((a, b) => a.priority - b.priority);
          const lowest = queue[queue.length - 1];
          if (!lowest || priority >= lowest.priority) {
            continue;
          }
          queue.pop();
          this.progressMap.delete(lowest.track.trackKey);
        }
      }

      queue.push({ track, priority });
      this.emitProgress(track.trackKey, 'queued', 0);
      touchedBuckets.add(bucket);
    }

    for (const bucket of touchedBuckets) {
      this.pendingQueues[bucket].sort((a, b) => a.priority - b.priority);
      this.pumpQueue(bucket);
    }
  }

  async ensureCached(
    track: Pick<Track, 'trackKey' | 'url' | 'title' | 'author' | 'durationSec' | 'thumbnail'>,
    timeoutMs = 20_000,
    options: { allowEphemeral?: boolean } = {},
  ): Promise<CacheEntry | null> {
    const bucket = this.resolveBucket(track);
    const existing = this.getCachedEntry(track.trackKey);
    if (existing) {
      this.touchCachedEntry(track.trackKey);
      return existing;
    }

    const bucketDir = this.getBucketDir(bucket);
    const bucketDownloader = this.getBucketDownloader(bucket);
    if (!bucketDir || !bucketDownloader) {
      if (bucket === 'spotify') {
        this.lastErrorMap.set(track.trackKey, 'Spotify 原生下載引擎尚未啟用或未連線。');
      }
      return null;
    }

    const persistentEnabled = this.isBucketEnabled(bucket);
    if (!persistentEnabled && !options.allowEphemeral) {
      return null;
    }

    if (!persistentEnabled && options.allowEphemeral) {
      this.ephemeralKeys.add(track.trackKey);
    } else {
      this.ephemeralKeys.delete(track.trackKey);
    }

    let active = this.activeDownloads[bucket].get(track.trackKey);
    if (!active) {
      // Remove from pending queue and start immediately with highest priority
      const queue = this.pendingQueues[bucket];
      const idx = queue.findIndex((j) => j.track.trackKey === track.trackKey);
      if (idx >= 0) queue.splice(idx, 1);
      active = this.startDownload(bucket, track, bucketDir, bucketDownloader);
    }

    if (timeoutMs <= 0) {
      return active;
    }

    return Promise.race([
      active,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ]);
  }

  cleanupEphemeral(trackKey: string): boolean {
    if (!this.ephemeralKeys.has(trackKey)) return false;
    const protectedKeys = this.getProtectedKeys();
    if (protectedKeys.has(trackKey)) return false;
    if (
      this.activeDownloads.youtube.has(trackKey) ||
      this.activeDownloads.spotify.has(trackKey)
    ) {
      return false;
    }

    this.ephemeralKeys.delete(trackKey);
    const entry = this.db.getCacheEntry(trackKey);
    if (!entry) return false;
    return this.removeEntryFromDiskAndDb(entry);
  }

  private pumpQueue(bucket: CacheBucket): void {
    const dir = this.getBucketDir(bucket);
    const downloader = this.getBucketDownloader(bucket);
    if (!dir || !downloader) return;

    if (bucket === 'spotify') {
      const cooldownMs = downloader.getPreCacheCooldownRemainingMs?.() ?? 0;
      if (cooldownMs > 0) {
        if (!this.spotifyCooldownTimer && this.pendingQueues.spotify.length > 0) {
          this.spotifyCooldownTimer = setTimeout(() => {
            this.spotifyCooldownTimer = null;
            this.pumpQueue('spotify');
          }, cooldownMs + 200);
          this.spotifyCooldownTimer.unref?.();
        }
        return;
      }
    }

    const concurrency = this.getBucketConcurrency(bucket);
    const activeMap = this.activeDownloads[bucket];
    const queue = this.pendingQueues[bucket];

    while (activeMap.size < concurrency && queue.length > 0) {
      const job = queue.shift();
      if (!job) break;
      if (this.getCachedEntry(job.track.trackKey)) continue;
      if (activeMap.has(job.track.trackKey)) continue;
      void this.startDownload(bucket, job.track, dir, downloader);
    }
  }

  private startDownload(
    bucket: CacheBucket,
    track: Pick<Track, 'trackKey' | 'url' | 'title' | 'author' | 'durationSec' | 'thumbnail'>,
    targetDir: string,
    downloader: AudioDownloader,
  ): Promise<CacheEntry | null> {
    const activeMap = this.activeDownloads[bucket];
    const promise = (async (): Promise<CacheEntry | null> => {
      this.lastErrorMap.delete(track.trackKey);
      this.emitProgress(track.trackKey, 'downloading', 1);
      try {
        const result = await downloader.downloadAudio(
          track.url,
          targetDir,
          track.trackKey,
          (pct) => this.emitProgress(track.trackKey, 'downloading', pct),
        );

        const now = Date.now();
        const entry: CacheEntry = {
          trackKey: track.trackKey,
          cacheBucket: bucket,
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
        if (!this.ephemeralKeys.has(track.trackKey)) {
          this.enforceQuota(bucket);
        }

        // Measure EBU R128 loudness in serialized background queue (max 1 FFmpeg process at a time)
        if (this.binaries) {
          this.enqueueLoudnessAnalysis(entry.trackKey, entry.filePath);
        }

        return entry;
      } catch (err) {
        const msg = (err as Error).message || String(err);
        this.setLastError(track.trackKey, msg);
        console.warn(`[CacheManager:${bucket}] 緩存失敗 (${track.title}):`, msg);
        this.emitProgress(track.trackKey, 'failed', 0);
        this.ephemeralKeys.delete(track.trackKey);
        return null;
      } finally {
        activeMap.delete(track.trackKey);
        this.pumpQueue(bucket);
      }
    })();

    activeMap.set(track.trackKey, promise);
    return promise;
  }

  private setLastError(trackKey: string, message: string): void {
    if (this.lastErrorMap.size >= MAX_STATUS_MAP_ENTRIES) {
      const oldest = this.lastErrorMap.keys().next().value;
      if (oldest) this.lastErrorMap.delete(oldest);
    }
    this.lastErrorMap.set(trackKey, message);
  }

  private enqueueLoudnessAnalysis(trackKey: string, filePath: string): void {
    if (!this.binaries || this.loudnessQueue.some((j) => j.trackKey === trackKey)) return;
    this.loudnessQueue.push({ trackKey, filePath });
    if (!this.loudnessRunning) {
      void this.pumpLoudnessQueue();
    }
  }

  private async pumpLoudnessQueue(): Promise<void> {
    if (this.loudnessRunning) return;
    this.loudnessRunning = true;
    try {
      while (this.loudnessQueue.length > 0) {
        const job = this.loudnessQueue.shift();
        if (!job || !this.binaries || !fs.existsSync(job.filePath)) continue;
        try {
          const ffmpeg = this.binaries.resolveFfmpeg();
          const info = await measureFileLoudness(ffmpeg, job.filePath);
          if (info) {
            this.db.updateCacheLoudness(job.trackKey, info);
          }
        } catch {
          // Non-critical; single-pass loudnorm acts as automatic fallback
        }
      }
    } finally {
      this.loudnessRunning = false;
    }
  }

  private emitProgress(trackKey: string, state: CacheState, progress: number): void {
    if (state === 'cached') {
      this.progressMap.delete(trackKey);
    } else {
      if (!this.progressMap.has(trackKey) && this.progressMap.size >= MAX_STATUS_MAP_ENTRIES) {
        const oldest = this.progressMap.keys().next().value;
        if (oldest) this.progressMap.delete(oldest);
      }
      this.progressMap.set(trackKey, { state, progress });
    }
    this.emit('progress', { trackKey, state, progress } satisfies CacheProgressEvent);
  }

  /**
   * Enforces per-bucket disk size quota via LRU eviction while strictly protecting
   * tracks that are currently playing or in any guild's queue.
   */
  enforceQuota(bucket: CacheBucket = 'youtube'): number {
    const maxBytes = this.getBucketMaxBytes(bucket);
    let totalBytes = this.db.getTotalCacheBytes(bucket);
    if (totalBytes <= maxBytes) return 0;

    const protectedKeys = this.getProtectedKeys();
    const lruEntries = this.db.listCacheEntries('lru', bucket);
    let evicted = 0;

    for (const entry of lruEntries) {
      if (totalBytes <= maxBytes) break;
      if (protectedKeys.has(entry.trackKey)) continue;
      if (this.activeDownloads[bucket].has(entry.trackKey)) continue;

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
    this.ephemeralKeys.delete(entry.trackKey);
    this.db.deleteCacheEntry(entry.trackKey);
    this.emitProgress(entry.trackKey, 'idle', 0);
    return true;
  }

  deleteEntry(trackKey: string, expectedBucket?: CacheBucket): boolean {
    const protectedKeys = this.getProtectedKeys();
    if (protectedKeys.has(trackKey)) {
      throw new Error('該曲目目前正在播放或位於佇列中，無法刪除緩存。');
    }
    const entry = this.db.getCacheEntry(trackKey);
    if (!entry) return false;
    const entryBucket: CacheBucket =
      entry.cacheBucket ?? (entry.trackKey.startsWith('sp_') ? 'spotify' : 'youtube');
    if (expectedBucket && entryBucket !== expectedBucket) {
      return false;
    }
    return this.removeEntryFromDiskAndDb(entry);
  }

  pruneUnused(bucket: CacheBucket = 'youtube'): { removedCount: number; freedBytes: number } {
    const protectedKeys = this.getProtectedKeys();
    const entries = this.db.listCacheEntries('lru', bucket);
    let removedCount = 0;
    let freedBytes = 0;

    for (const entry of entries) {
      if (protectedKeys.has(entry.trackKey)) continue;
      if (this.activeDownloads[bucket].has(entry.trackKey)) continue;
      if (this.removeEntryFromDiskAndDb(entry)) {
        removedCount++;
        freedBytes += entry.fileSizeBytes;
      }
    }
    return { removedCount, freedBytes };
  }

  clearBucket(bucket: CacheBucket): { removedCount: number; freedBytes: number } {
    const res = this.pruneUnused(bucket);
    const dir = this.getBucketDir(bucket);
    if (dir && fs.existsSync(dir)) {
      // Remove any leftover orphan files in this bucket's directory without touching protected cached entries
      const remaining = this.db.listCacheEntries('recent', bucket);
      const validPaths = new Set(remaining.map((e) => path.resolve(e.filePath)));
      this.cleanupOrphansInDir(dir, validPaths, bucket === 'spotify');
    }
    return res;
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
    const entries = this.db.listCacheEntries('recent', 'youtube').map((e) => ({
      ...e,
      isProtected: protectedKeys.has(e.trackKey),
    }));
    const maxBytes = this.getBucketMaxBytes('youtube');
    const totalBytes = entries.reduce((sum, e) => sum + e.fileSizeBytes, 0);

    return {
      totalBytes,
      maxBytes,
      fileCount: entries.length,
      activeDownloads: this.activeDownloads.youtube.size,
      pendingDownloads: this.pendingQueues.youtube.length,
      entries,
    };
  }

  getSpotifyStats(): SpotifyCacheStats {
    const protectedKeys = this.getProtectedKeys();
    const entries = this.db.listCacheEntries('recent', 'spotify').map((e) => ({
      ...e,
      isProtected: protectedKeys.has(e.trackKey),
    }));
    const maxBytes = this.getBucketMaxBytes('spotify');
    const totalBytes = entries.reduce((sum, e) => sum + e.fileSizeBytes, 0);

    return {
      enabled: this.isBucketEnabled('spotify'),
      cacheDir: this.spotifyCacheDir ?? '',
      totalBytes,
      maxBytes,
      fileCount: entries.length,
      activeDownloads: this.activeDownloads.spotify.size,
      pendingDownloads: this.pendingQueues.spotify.length,
      entries,
    };
  }
}
