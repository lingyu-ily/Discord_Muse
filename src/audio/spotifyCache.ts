import fs from 'node:fs';
import path from 'node:path';
import type { AppDatabase } from '../db/repositories.js';
import type { SpotifyCacheEntryInfo, SpotifyCacheStats, Track } from '../types/music.js';

interface ActiveTrackHint {
  trackKey: string;
  title: string;
  author: string;
  durationSec: number;
  url: string;
  observedAt: number;
}

/**
 * Manages Spotify's dedicated encrypted audio cache directory (`data/spotify-cache/`),
 * kept strictly separate from YouTube's `CacheManager` (`data/cache/`).
 */
export class SpotifyCacheService {
  private lastKnownMtimes = new Map<string, number>();
  private activeHint: ActiveTrackHint | null = null;
  private scanTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly db: AppDatabase,
    private readonly cacheDir: string,
  ) {
    fs.mkdirSync(this.cacheDir, { recursive: true });
    this.snapshotCurrentFiles();
  }

  getCacheDir(): string {
    return this.cacheDir;
  }

  private collectFiles(dir: string, baseDir: string, acc: SpotifyCacheEntryInfo[]): void {
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const item of items) {
      const fullPath = path.join(dir, item.name);
      if (item.isDirectory()) {
        this.collectFiles(fullPath, baseDir, acc);
      } else if (item.isFile()) {
        try {
          const stat = fs.statSync(fullPath);
          acc.push({
            relativePath: path.relative(baseDir, fullPath).replace(/\\/g, '/'),
            fileSizeBytes: stat.size,
            modifiedAt: stat.mtimeMs,
          });
        } catch {
          // ignore transient/deleted files
        }
      }
    }
  }

  private snapshotCurrentFiles(): SpotifyCacheEntryInfo[] {
    const entries: SpotifyCacheEntryInfo[] = [];
    if (fs.existsSync(this.cacheDir)) {
      this.collectFiles(this.cacheDir, this.cacheDir, entries);
    }
    const nextMap = new Map<string, number>();
    for (const e of entries) {
      nextMap.set(e.relativePath, e.modifiedAt);
    }
    this.lastKnownMtimes = nextMap;
    return entries;
  }

  /**
   * Associates newly created/updated files in `data/spotify-cache/` with the Spotify track
   * currently being played, so the cache UI can display readable track titles & artists.
   */
  observePlayingTrack(
    track: Pick<Track, 'trackKey' | 'title' | 'author' | 'durationSec' | 'url'>,
  ): void {
    const sameTrack = this.activeHint?.trackKey === track.trackKey;
    if (!sameTrack) {
      this.reconcileNewlyWrittenFiles();
      this.activeHint = {
        trackKey: track.trackKey,
        title: track.title,
        author: track.author,
        durationSec: track.durationSec,
        url: track.url,
        observedAt: Date.now(),
      };
    }

    if (this.scanTimer) clearTimeout(this.scanTimer);
    this.scanTimer = setTimeout(() => {
      this.scanTimer = null;
      this.reconcileNewlyWrittenFiles();
    }, 3_000);
    this.scanTimer.unref?.();
  }

  dispose(): void {
    if (this.scanTimer) {
      clearTimeout(this.scanTimer);
      this.scanTimer = null;
    }
    this.activeHint = null;
  }

  reconcileNewlyWrittenFiles(): void {
    const entries: SpotifyCacheEntryInfo[] = [];
    if (fs.existsSync(this.cacheDir)) {
      this.collectFiles(this.cacheDir, this.cacheDir, entries);
    }

    const hint = this.activeHint;
    const hintFresh = hint && Date.now() - hint.observedAt < 5 * 60_000;
    let existingMeta: ReturnType<AppDatabase['listSpotifyCacheMeta']>;
    try {
      existingMeta = this.db.listSpotifyCacheMeta();
    } catch {
      return;
    }

    for (const entry of entries) {
      const prevMtime = this.lastKnownMtimes.get(entry.relativePath);
      const isNewOrUpdated = prevMtime === undefined || entry.modifiedAt > prevMtime;
      if (hintFresh && isNewOrUpdated && !existingMeta.has(entry.relativePath)) {
        this.db.upsertSpotifyCacheMeta({
          relativePath: entry.relativePath,
          trackKey: hint.trackKey,
          title: hint.title,
          author: hint.author,
          durationSec: hint.durationSec,
          url: hint.url,
        });
        existingMeta.set(entry.relativePath, {
          trackKey: hint.trackKey,
          title: hint.title,
          author: hint.author,
          durationSec: hint.durationSec,
          url: hint.url,
        });
      }
    }

    const nextMap = new Map<string, number>();
    for (const e of entries) {
      nextMap.set(e.relativePath, e.modifiedAt);
    }
    this.lastKnownMtimes = nextMap;
  }

  getStats(): SpotifyCacheStats {
    this.reconcileNewlyWrittenFiles();
    const globalSettings = this.db.getGlobalSettings();
    const entries: SpotifyCacheEntryInfo[] = [];
    if (fs.existsSync(this.cacheDir)) {
      this.collectFiles(this.cacheDir, this.cacheDir, entries);
    }
    entries.sort((a, b) => b.modifiedAt - a.modifiedAt);

    const metaMap = this.db.listSpotifyCacheMeta();
    const diskPaths = new Set(entries.map((e) => e.relativePath));
    for (const rel of metaMap.keys()) {
      if (!diskPaths.has(rel)) {
        this.db.deleteSpotifyCacheMeta(rel);
      }
    }

    const enriched: SpotifyCacheEntryInfo[] = entries.map((e) => {
      const m = metaMap.get(e.relativePath);
      return m
        ? {
            ...e,
            trackKey: m.trackKey,
            title: m.title,
            author: m.author,
            durationSec: m.durationSec,
            url: m.url,
          }
        : e;
    });

    const totalBytes = enriched.reduce((sum, e) => sum + e.fileSizeBytes, 0);
    const maxBytes = globalSettings.spotifyCacheMaxSizeMb * 1024 * 1024;

    return {
      enabled: globalSettings.spotifyCacheEnabled,
      cacheDir: this.cacheDir,
      totalBytes,
      maxBytes,
      fileCount: enriched.length,
      entries: enriched.slice(0, 200),
    };
  }

  /**
   * Deletes a single cached file inside `data/spotify-cache/` with path-traversal protection.
   */
  deleteEntry(relativePath: string): boolean {
    const normalized = relativePath.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized || normalized.includes('..')) {
      throw new Error('無效的快取檔案路徑。');
    }
    const baseResolved = path.resolve(this.cacheDir);
    const targetResolved = path.resolve(baseResolved, normalized);
    if (!targetResolved.startsWith(baseResolved + path.sep)) {
      throw new Error('無效的快取檔案路徑。');
    }
    if (!fs.existsSync(targetResolved) || !fs.statSync(targetResolved).isFile()) {
      this.db.deleteSpotifyCacheMeta(normalized);
      return false;
    }

    fs.unlinkSync(targetResolved);
    this.db.deleteSpotifyCacheMeta(normalized);
    this.lastKnownMtimes.delete(normalized);

    // Clean empty parent directories inside cacheDir
    let dir = path.dirname(targetResolved);
    while (dir.startsWith(baseResolved + path.sep)) {
      try {
        if (fs.readdirSync(dir).length === 0) {
          fs.rmdirSync(dir);
          dir = path.dirname(dir);
        } else {
          break;
        }
      } catch {
        break;
      }
    }
    return true;
  }

  /**
   * Clears all cached files under `data/spotify-cache/` without touching YouTube cache (`data/cache/`).
   */
  async clearCache(hooks?: {
    beforeClear?: () => Promise<void>;
    afterClear?: () => Promise<void>;
  }): Promise<{ removedCount: number; freedBytes: number }> {
    await hooks?.beforeClear?.();
    let removedCount = 0;
    let freedBytes = 0;

    try {
      if (fs.existsSync(this.cacheDir)) {
        const beforeEntries: SpotifyCacheEntryInfo[] = [];
        this.collectFiles(this.cacheDir, this.cacheDir, beforeEntries);
        removedCount = beforeEntries.length;
        freedBytes = beforeEntries.reduce((sum, e) => sum + e.fileSizeBytes, 0);

        for (const name of fs.readdirSync(this.cacheDir)) {
          fs.rmSync(path.join(this.cacheDir, name), { recursive: true, force: true });
        }
      }
      fs.mkdirSync(this.cacheDir, { recursive: true });
      this.db.clearSpotifyCacheMeta();
      this.lastKnownMtimes.clear();
    } finally {
      await hooks?.afterClear?.();
    }

    return { removedCount, freedBytes };
  }
}
