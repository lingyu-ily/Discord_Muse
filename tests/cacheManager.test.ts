import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CacheManager, type AudioDownloader } from '../src/audio/cacheManager.js';
import { AppDatabase } from '../src/db/repositories.js';

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'discord-muse-cache-test-'));
}

test('CacheManager persists files, enforces LRU quota, and never evicts protected tracks', async () => {
  const root = createTempDir();
  const dbPath = path.join(root, 'test.sqlite');
  const cacheDir = path.join(root, 'cache');

  const db = new AppDatabase(dbPath, { cacheMaxSizeMb: 64 });
  const fakeDownloader: AudioDownloader = {
    async downloadAudio(_url, dir, trackKey) {
      const filePath = path.join(dir, `${trackKey}.opus`);
      const buf = Buffer.alloc(1024 * 512, 1); // 0.5 MB
      fs.writeFileSync(filePath, buf);
      return { filePath, fileSizeBytes: buf.length };
    },
  };

  try {
    const cache = new CacheManager(db, cacheDir, fakeDownloader, null);
    const protectedKeys = new Set<string>(['yt_track1']);
    cache.setProtectedKeysProvider(() => protectedKeys);

    // Manually seed 3 cached entries totalling 90 MB while setting quota to 64 MB
    const now = Date.now();
    const seedEntry = (key: string, sizeMb: number, lastAccessedOffsetMs: number) => {
      const filePath = path.join(cacheDir, `${key}.opus`);
      fs.writeFileSync(filePath, Buffer.alloc(1024, 2));
      db.upsertCacheEntry({
        trackKey: key,
        sourceUrl: `https://example.com/${key}`,
        title: `Title ${key}`,
        author: 'Tester',
        durationSec: 180,
        thumbnail: null,
        filePath,
        fileSizeBytes: sizeMb * 1024 * 1024,
        loudness: null,
        lastAccessedAt: now - lastAccessedOffsetMs,
        createdAt: now - lastAccessedOffsetMs,
      });
    };

    // track1 is OLDEST (300s ago) but PROTECTED
    seedEntry('yt_track1', 30, 300_000);
    // track2 is second oldest (200s ago) and UNPROTECTED -> should be evicted first
    seedEntry('yt_track2', 35, 200_000);
    // track3 is newest (100s ago) and UNPROTECTED -> should stay (30 + 30 = 60 <= 64 MB)
    seedEntry('yt_track3', 30, 100_000);

    const evicted = cache.enforceQuota();
    assert.equal(evicted, 1);
    assert.ok(cache.getCachedEntry('yt_track1'), 'Protected oldest track must NOT be evicted');
    assert.equal(cache.getCachedEntry('yt_track2'), null, 'Unprotected LRU track must be evicted');
    assert.ok(cache.getCachedEntry('yt_track3'), 'Newest track must remain cached');

    // Protected track cannot be manually deleted
    assert.throws(() => cache.deleteEntry('yt_track1'));

    // Downloading a new track via ensureCached works and stores metadata
    const downloaded = await cache.ensureCached({
      trackKey: 'yt_new',
      url: 'https://www.youtube.com/watch?v=new',
      title: 'New Track',
      author: 'Artist',
      durationSec: 120,
      thumbnail: null,
    });
    assert.ok(downloaded);
    assert.ok(fs.existsSync(downloaded.filePath));

    // Prune unused removes track3 and yt_new, keeps protected track1
    const pruned = cache.pruneUnused();
    assert.equal(pruned.removedCount, 2);
    assert.ok(cache.getCachedEntry('yt_track1'));
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
