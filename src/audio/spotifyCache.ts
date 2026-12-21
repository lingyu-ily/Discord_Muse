import fs from 'node:fs';
import path from 'node:path';
import type { AppDatabase } from '../db/repositories.js';
import type { SpotifyCacheEntryInfo, SpotifyCacheStats } from '../types/music.js';

/**
 * Manages Spotify's dedicated encrypted audio cache directory (`data/spotify-cache/`),
 * kept strictly separate from YouTube's `CacheManager` (`data/cache/`).
 */
export class SpotifyCacheService {
  constructor(
    private readonly db: AppDatabase,
    private readonly cacheDir: string,
  ) {
    fs.mkdirSync(this.cacheDir, { recursive: true });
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

  getStats(): SpotifyCacheStats {
    const globalSettings = this.db.getGlobalSettings();
    const entries: SpotifyCacheEntryInfo[] = [];
    if (fs.existsSync(this.cacheDir)) {
      this.collectFiles(this.cacheDir, this.cacheDir, entries);
    }
    entries.sort((a, b) => b.modifiedAt - a.modifiedAt);

    const totalBytes = entries.reduce((sum, e) => sum + e.fileSizeBytes, 0);
    const maxBytes = globalSettings.spotifyCacheMaxSizeMb * 1024 * 1024;

    return {
      enabled: globalSettings.spotifyCacheEnabled,
      cacheDir: this.cacheDir,
      totalBytes,
      maxBytes,
      fileCount: entries.length,
      entries: entries.slice(0, 100),
    };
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
    } finally {
      await hooks?.afterClear?.();
    }

    return { removedCount, freedBytes };
  }
}
