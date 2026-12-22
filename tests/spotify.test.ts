import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { LibrespotSession } from '@sonn-audio/node-librespot';
import { BinaryManager } from '../src/audio/binaryManager.js';
import { CacheManager, type AudioDownloader } from '../src/audio/cacheManager.js';
import { PlayerManager } from '../src/audio/playerManager.js';
import { analyzeInputUrl } from '../src/audio/playlistUrl.js';
import {
  SpotifyService,
  parseSpotifyEmbedCollectionHtml,
  parseSpotifyEmbedTrackHtml,
} from '../src/audio/spotify.js';
import {
  SPOTIFY_AUDIO_IV,
  SpotifyAudioEngine,
  decryptSpotifyAudioToFile,
  findOggHeaderOffset,
  isInvalidCachedSpotifyOgg,
  parseOAuthCallbackInput,
  type LibrespotBinding,
} from '../src/audio/spotifyAudioEngine.js';
import { YtDlpService, isTrackAllowedInMode, validateQueryForMode } from '../src/audio/ytdlp.js';
import { loadConfig } from '../src/config.js';
import { AppDatabase } from '../src/db/repositories.js';
import { ControlPanelManager } from '../src/discord/panelManager.js';
import { PresenceManager } from '../src/discord/presenceManager.js';
import { ActionLogService } from '../src/services/actionLogService.js';
import { createWebServer } from '../src/web/server.js';

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'discord-muse-spotify-test-'));
}

function buildValidOggPayload(body: Buffer): Buffer {
  // Minimal OggS + \x01vorbis header prefix matching a real Vorbis BOS page
  const pageHeader = Buffer.alloc(28, 0);
  pageHeader.write('OggS', 0, 'ascii');
  return Buffer.concat([pageHeader, Buffer.from('\x01vorbis', 'binary'), body]);
}

function buildEncryptedSpotifyOgg(keyHex: string, payloadBytes: Buffer): Buffer {
  // Real Spotify OGG files start with a 167-byte (0xa7) placeholder page that ALSO begins with 'OggS'
  const customHeader = Buffer.alloc(167, 0xaa);
  customHeader.write('OggS', 0, 'ascii');
  const oggPlain = Buffer.concat([customHeader, buildValidOggPayload(payloadBytes)]);
  const cipher = crypto.createCipheriv(
    'aes-128-ctr',
    Buffer.from(keyHex, 'hex'),
    SPOTIFY_AUDIO_IV,
  );
  return Buffer.concat([cipher.update(oggPlain), cipher.final()]);
}

test('playback source mode defaults to youtube and enforces youtube / spotify / dual rules', () => {
  const root = createTempDir();
  const db = new AppDatabase(path.join(root, 'test.sqlite'));
  try {
    const def = db.getGuildSettings('g1');
    assert.equal(def.playbackSourceMode, 'youtube');

    const ytAnalysis = analyzeInputUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    const spAnalysis = analyzeInputUrl('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT');
    const searchAnalysis = analyzeInputUrl('YOASOBI 夜に駆ける');

    assert.equal(validateQueryForMode(ytAnalysis, 'youtube'), null);
    assert.equal(validateQueryForMode(searchAnalysis, 'youtube'), null);
    assert.ok(validateQueryForMode(spAnalysis, 'youtube')?.includes('YouTube 模式'));

    assert.equal(validateQueryForMode(spAnalysis, 'spotify'), null);
    assert.equal(validateQueryForMode(searchAnalysis, 'spotify'), null);
    assert.ok(validateQueryForMode(ytAnalysis, 'spotify')?.includes('Spotify 模式'));

    assert.equal(validateQueryForMode(ytAnalysis, 'dual'), null);
    assert.equal(validateQueryForMode(spAnalysis, 'dual'), null);

    const ytTrack = { source: 'youtube', url: 'https://youtu.be/dQw4w9WgXcQ', trackKey: 'yt_dQw4w9WgXcQ' };
    const spTrack = { source: 'spotify', url: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT', trackKey: 'sp_4cOdK2wGLETKBW3PvgPWqT' };
    assert.equal(isTrackAllowedInMode(ytTrack, 'youtube'), true);
    assert.equal(isTrackAllowedInMode(spTrack, 'youtube'), false);
    assert.equal(isTrackAllowedInMode(ytTrack, 'spotify'), false);
    assert.equal(isTrackAllowedInMode(spTrack, 'spotify'), true);
    assert.equal(isTrackAllowedInMode(ytTrack, 'dual'), true);
    assert.equal(isTrackAllowedInMode(spTrack, 'dual'), true);

    const updated = db.updateGuildSettings('g1', { playbackSourceMode: 'dual' });
    assert.equal(updated.playbackSourceMode, 'dual');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('decryptSpotifyAudioToFile decrypts AES-128-CTR stream, strips 167-byte Spotify Ogg header, and reports progress', async () => {
  const root = createTempDir();
  const keyHex = '00112233445566778899aabbccddeeff';
  const bodyPayload = Buffer.from('VORBIS_AUDIO_FRAME_DATA_'.repeat(64), 'utf8');
  const encrypted = buildEncryptedSpotifyOgg(keyHex, bodyPayload);

  const progressValues: number[] = [];
  const mockFetch = (async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const half = Math.floor(encrypted.length / 2);
        controller.enqueue(new Uint8Array(encrypted.subarray(0, half)));
        controller.enqueue(new Uint8Array(encrypted.subarray(half)));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-length': String(encrypted.length) },
    });
  }) as typeof fetch;

  try {
    // Must skip the placeholder 'OggS' at offset 0 and locate the real Vorbis BOS 'OggS' at 0xa7 (167)
    const fakeWithPlaceholder = Buffer.concat([
      Buffer.concat([Buffer.from('OggS', 'ascii'), Buffer.alloc(163, 0xaa)]),
      buildValidOggPayload(Buffer.from('audio')),
    ]);
    assert.equal(findOggHeaderOffset(fakeWithPlaceholder), 167);

    const res = await decryptSpotifyAudioToFile({
      cdnUrl: 'https://audio-fa.scdn.co/audio/test',
      keyHex,
      format: 'OGG_VORBIS_320',
      cacheDir: root,
      trackKey: 'sp_4cOdK2wGLETKBW3PvgPWqT',
      onProgress: (pct) => progressValues.push(pct),
      fetchImpl: mockFetch,
    });

    assert.ok(res.filePath.endsWith('sp_4cOdK2wGLETKBW3PvgPWqT.ogg'));
    assert.equal(fs.existsSync(res.filePath), true);
    const written = fs.readFileSync(res.filePath);
    assert.equal(written.subarray(0, 4).toString('ascii'), 'OggS');
    assert.equal(written.indexOf(Buffer.from('\x01vorbis', 'binary')), 28);
    assert.deepEqual(written.subarray(35), bodyPayload);
    assert.equal(res.fileSizeBytes, written.length);
    assert.equal(isInvalidCachedSpotifyOgg(res.filePath), false);
    assert.ok(progressValues.includes(100));

    // Verify unstripped legacy file is detected as invalid
    const badPath = path.join(root, 'bad_unstripped.ogg');
    fs.writeFileSync(badPath, fakeWithPlaceholder);
    assert.equal(isInvalidCachedSpotifyOgg(badPath), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('SpotifyAudioEngine completes PKCE OAuth, persists credentials, downloads with AudioKey code 2 retry, and queries catalog without Connect', async () => {
  const root = createTempDir();
  const spotifyDir = path.join(root, 'spotify');
  const spCacheDir = path.join(root, 'spotify-cache');
  const keyHex = 'ffeeddccbbaa99887766554433221100';
  const bodyPayload = Buffer.from('DECRYPTED_TRACK_CONTENT_'.repeat(40), 'utf8');
  const encrypted = buildEncryptedSpotifyOgg(keyHex, bodyPayload);

  let resolveCalls = 0;
  let sessionClosed = 0;

  const fakeSession: LibrespotSession = {
    streamTrack() {
      throw new Error('streamTrack must not be called in unified download mode');
    },
    resolveAudioFile() {
      throw new Error('use resolveAudioFileAsync');
    },
    async resolveAudioFileAsync({ uri }) {
      resolveCalls++;
      if (resolveCalls === 1) {
        throw new Error('audio_key_error: Spotify refused audio key (code 2)');
      }
      assert.equal(uri, 'spotify:track:4cOdK2wGLETKBW3PvgPWqT');
      return {
        cdnUrl: 'https://cdn.spotify.test/file/123',
        keyHex,
        format: 'OGG_VORBIS_320',
      };
    },
    async getTokens() {
      return {
        accessToken: 'first-party-bearer',
        tokenType: 'Bearer',
        clientToken: 'first-party-client-token',
        expiresInMs: 3_600_000,
      };
    },
    async close() {
      sessionClosed++;
    },
  };

  let createdWithCredPath = '';
  const fakeBinding: LibrespotBinding = {
    async loginWithAccessToken(token) {
      assert.equal(token, 'oauth-access-token-xyz');
      return {
        username: 'premium_tester',
        credentialsJson: JSON.stringify({ username: 'premium_tester', auth_data: 'blob' }),
      };
    },
    async createSessionWithCredentials(credPath) {
      createdWithCredPath = credPath;
      return fakeSession;
    },
  };

  const mockFetch = (async (input: string | URL) => {
    const url = String(input);
    if (url === 'https://accounts.spotify.com/api/token') {
      return new Response(JSON.stringify({ access_token: 'oauth-access-token-xyz' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === 'https://cdn.spotify.test/file/123') {
      return new Response(new Uint8Array(encrypted), {
        status: 200,
        headers: { 'content-length': String(encrypted.length) },
      });
    }
    if (url.startsWith('https://api.spotify.com/v1/search?')) {
      return new Response(
        JSON.stringify({
          tracks: {
            items: [
              {
                uri: 'spotify:track:7ouMYWpwJ422jRcDASZB7P',
                name: 'Knights of Cydonia',
                artists: [{ name: 'Muse' }],
                duration_ms: 366000,
                album: { name: 'Black Holes', images: [{ url: 'https://i.scdn.co/image/muse' }] },
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  const engine = new SpotifyAudioEngine({
    enabled: true,
    spotifyDir,
    bitrate: 320,
    enableLocalCallbackServer: false,
    minRequestSpacingMs: 0,
    retryBackoffMs: [15],
    bindingLoader: async () => fakeBinding,
    fetchImpl: mockFetch,
  });

  try {
    // Parse callback input formats
    assert.deepEqual(parseOAuthCallbackInput('http://127.0.0.1:8898/login?code=abc&state=xyz'), {
      code: 'abc',
      state: 'xyz',
    });
    assert.deepEqual(parseOAuthCallbackInput('bare_code_123'), {
      code: 'bare_code_123',
      state: null,
    });

    await engine.start();
    const awaiting = engine.getStatus();
    assert.equal(awaiting.state, 'awaiting_auth');
    assert.ok(awaiting.authUrl?.startsWith('https://accounts.spotify.com/authorize?'));

    const stateParam = new URL(awaiting.authUrl!).searchParams.get('state')!;
    // Wrong state is rejected
    await assert.rejects(
      () => engine.completeAuthCallback('http://127.0.0.1:8898/login?code=ok&state=wrong'),
      /state 驗證不符/,
    );

    const readyStatus = await engine.completeAuthCallback(
      `http://127.0.0.1:8898/login?code=auth_code_1&state=${encodeURIComponent(stateParam)}`,
    );
    assert.equal(readyStatus.state, 'ready');
    assert.equal(readyStatus.accountUsername, 'premium_tester');
    assert.equal(readyStatus.authUrl, null);
    assert.ok(fs.existsSync(createdWithCredPath));

    // Download retries once after code 2 AudioKey refusal and produces playable .ogg file
    const dl = await engine.downloadAudio(
      'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
      spCacheDir,
      'sp_4cOdK2wGLETKBW3PvgPWqT',
    );
    assert.equal(resolveCalls, 2);
    assert.equal(fs.readFileSync(dl.filePath).subarray(0, 4).toString('ascii'), 'OggS');

    // Catalog search uses session.getTokens() without Spotify Connect
    const searchItems = await engine.searchTracks('Knights of Cydonia', 5);
    assert.equal(searchItems.length, 1);
    assert.equal(searchItems[0].uri, 'spotify:track:7ouMYWpwJ422jRcDASZB7P');
    assert.equal(searchItems[0].name, 'Knights of Cydonia');

    // Resetting credentials removes persisted file and returns to awaiting_auth
    await engine.resetCredentials();
    assert.equal(fs.existsSync(createdWithCredPath), false);
    assert.equal(engine.getStatus().state, 'awaiting_auth');
    assert.ok(sessionClosed >= 1);
  } finally {
    await engine.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Dual-bucket CacheManager isolates YouTube & Spotify caches, supports ephemeral Spotify playback, and preserves protected tracks', async () => {
  const root = createTempDir();
  const db = new AppDatabase(path.join(root, 'test.sqlite'), {
    cacheMaxSizeMb: 512,
    spotifyCacheEnabled: true,
    spotifyCacheMaxSizeMb: 256,
  });
  const ytCacheDir = path.join(root, 'cache');
  const spCacheDir = path.join(root, 'spotify-cache');

  // Seed a legacy go-librespot unindexed file in data/spotify-cache/ to confirm startup cleanup
  fs.mkdirSync(path.join(spCacheDir, 'legacy_chunks'), { recursive: true });
  fs.writeFileSync(path.join(spCacheDir, 'legacy_chunks', 'encrypted.bin'), Buffer.alloc(1024, 9));

  let ytDownloadCalled = 0;
  let spDownloadCalled = 0;
  const fakeYtDownloader: AudioDownloader = {
    async downloadAudio(_url, dir, trackKey) {
      ytDownloadCalled++;
      const filePath = path.join(dir, `${trackKey}.opus`);
      fs.writeFileSync(filePath, Buffer.alloc(4096, 1));
      return { filePath, fileSizeBytes: 4096 };
    },
  };
  const fakeSpDownloader: AudioDownloader = {
    async downloadAudio(_url, dir, trackKey) {
      spDownloadCalled++;
      const filePath = path.join(dir, `${trackKey}.ogg`);
      const content = buildValidOggPayload(Buffer.alloc(8192 - 35, 2));
      fs.writeFileSync(filePath, content);
      return { filePath, fileSizeBytes: content.length };
    },
  };

  try {
    const cache = new CacheManager(db, ytCacheDir, fakeYtDownloader, null, {
      cacheDir: spCacheDir,
      downloader: fakeSpDownloader,
    });

    // Legacy unindexed go-librespot chunks are cleaned on startup
    assert.equal(fs.existsSync(path.join(spCacheDir, 'legacy_chunks', 'encrypted.bin')), false);

    // Download one YouTube track & two Spotify tracks into separate directories
    const ytEntry = await cache.ensureCached({
      trackKey: 'yt_abc12345678',
      url: 'https://www.youtube.com/watch?v=abc12345678',
      title: 'YT Song',
      author: 'YT Author',
      durationSec: 120,
      thumbnail: null,
    });
    const spEntry1 = await cache.ensureCached({
      trackKey: 'sp_4cOdK2wGLETKBW3PvgPWqT',
      url: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
      title: 'Spotify Song 1',
      author: 'Spotify Artist',
      durationSec: 213,
      thumbnail: null,
    });
    const spEntry2 = await cache.ensureCached({
      trackKey: 'sp_7ouMYWpwJ422jRcDASZB7P',
      url: 'https://open.spotify.com/track/7ouMYWpwJ422jRcDASZB7P',
      title: 'Spotify Song 2',
      author: 'Muse',
      durationSec: 366,
      thumbnail: null,
    });

    assert.equal(ytDownloadCalled, 1);
    assert.equal(spDownloadCalled, 2);
    assert.ok(ytEntry?.filePath.startsWith(ytCacheDir));
    assert.ok(spEntry1?.filePath.startsWith(spCacheDir));
    assert.ok(spEntry2?.filePath.startsWith(spCacheDir));

    // Protect spEntry1 so clear/delete cannot remove an actively playing Spotify track
    const protectedKeys = new Set<string>(['sp_4cOdK2wGLETKBW3PvgPWqT']);
    cache.setProtectedKeysProvider(() => protectedKeys);

    const ytStats = cache.getStats();
    const spStats = cache.getSpotifyStats();
    assert.equal(ytStats.fileCount, 1);
    assert.equal(ytStats.totalBytes, 4096);
    assert.equal(spStats.enabled, true);
    assert.equal(spStats.maxBytes, 256 * 1024 * 1024);
    assert.equal(spStats.fileCount, 2);
    assert.equal(spStats.totalBytes, 16384);

    assert.throws(() => cache.deleteEntry('sp_4cOdK2wGLETKBW3PvgPWqT', 'spotify'), /保護|佇列/);
    assert.equal(cache.deleteEntry('yt_abc12345678', 'spotify'), false);

    // Clearing Spotify bucket removes unprotected spEntry2, keeps protected spEntry1 and YouTube cache intact
    const cleared = cache.clearBucket('spotify');
    assert.equal(cleared.removedCount, 1);
    assert.equal(cleared.freedBytes, 8192);
    assert.equal(cache.getSpotifyStats().fileCount, 1);
    assert.ok(cache.getCachedEntry('yt_abc12345678'), 'YouTube cache must remain intact');

    // Disabling persistent Spotify cache still allows ephemeral playback download & auto cleanup
    db.updateGlobalSettings({ spotifyCacheEnabled: false });
    const ephemeral = await cache.ensureCached(
      {
        trackKey: 'sp_1111111111111111111111',
        url: 'https://open.spotify.com/track/1111111111111111111111',
        title: 'Ephemeral Spotify',
        author: 'Artist',
        durationSec: 180,
        thumbnail: null,
      },
      5_000,
      { allowEphemeral: true },
    );
    assert.ok(ephemeral);
    assert.equal(fs.existsSync(ephemeral.filePath), true);

    assert.equal(cache.cleanupEphemeral('sp_1111111111111111111111'), true);
    assert.equal(fs.existsSync(ephemeral.filePath), false);
    assert.equal(cache.getCachedEntry('sp_1111111111111111111111'), null);

    // Scheduling a 20-track Spotify playlist caps the lookahead precache window to 2 tracks
    db.updateGlobalSettings({ spotifyCacheEnabled: true });
    const releaseBlocker: Array<() => void> = [];
    const slowSpDownloader: AudioDownloader = {
      async downloadAudio(_url, dir, trackKey) {
        await new Promise<void>((resolve) => releaseBlocker.push(resolve));
        const filePath = path.join(dir, `${trackKey}.ogg`);
        const content = buildValidOggPayload(Buffer.alloc(1024, 3));
        fs.writeFileSync(filePath, content);
        return { filePath, fileSizeBytes: content.length };
      },
    };
    const cappedCache = new CacheManager(db, ytCacheDir, fakeYtDownloader, null, {
      cacheDir: spCacheDir,
      downloader: slowSpDownloader,
    });
    const bigPlaylist = Array.from({ length: 20 }, (_, i) => ({
      trackKey: `sp_playlisttrack${String(i).padStart(7, '0')}`,
      url: `https://open.spotify.com/track/${String(i).padStart(22, 'a')}`,
      title: `Track ${i}`,
      author: 'Artist',
      durationSec: 200,
      thumbnail: null,
    }));
    cappedCache.schedulePreCache(bigPlaylist, 10);
    const counts = cappedCache.getSpotifyQueueCounts();
    assert.equal(counts.activeDownloads + counts.pendingDownloads, 2);
    assert.equal(counts.activeDownloads, 1);
    assert.equal(counts.pendingDownloads, 1);
    while (releaseBlocker.length > 0) {
      releaseBlocker.shift()?.();
      await new Promise((r) => setTimeout(r, 10));
    }
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('parseSpotifyEmbedTrackHtml & parseSpotifyEmbedCollectionHtml parse metadata and clean NBSP', () => {
  const trackPayload = {
    props: {
      pageProps: {
        state: {
          data: {
            entity: {
              title: '夜に駆ける',
              artists: [{ name: 'YOASOBI' }],
              duration: 261000,
              visualIdentity: {
                image: [
                  { url: 'https://i.scdn.co/image/small', maxWidth: 300 },
                  { url: 'https://i.scdn.co/image/large', maxWidth: 640 },
                ],
              },
            },
          },
        },
      },
    },
  };
  const trackHtml = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(trackPayload)}</script></body></html>`;
  const track = parseSpotifyEmbedTrackHtml(trackHtml, 'track', '4cOdK2wGLETKBW3PvgPWqT');
  assert.equal(track.trackKey, 'sp_4cOdK2wGLETKBW3PvgPWqT');
  assert.equal(track.title, '夜に駆ける');
  assert.equal(track.author, 'YOASOBI');
  assert.equal(track.durationSec, 261);
  assert.equal(track.thumbnail, 'https://i.scdn.co/image/large');

  const playlistPayload = {
    props: {
      pageProps: {
        state: {
          data: {
            entity: {
              name: 'My Chill Playlist',
              coverArt: { sources: [{ url: 'https://i.scdn.co/image/cover', width: 640 }] },
              trackList: [
                {
                  uri: 'spotify:track:1111111111111111111111',
                  title: 'Track One',
                  subtitle: 'Artist A,\u00a0Artist B',
                  duration: 185000,
                },
                {
                  uri: 'spotify:local:ignored',
                  title: 'Local File',
                  duration: 100000,
                },
                {
                  uri: 'spotify:track:2222222222222222222222',
                  title: 'Track Two',
                  subtitle: 'Artist C',
                  duration: 205000,
                },
              ],
            },
          },
        },
      },
    },
  };
  const plHtml = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(playlistPayload)}</script>`;
  const inspection = parseSpotifyEmbedCollectionHtml(plHtml, 'playlist', '37i9dQZF1DXcBWIGoYBM5M');
  assert.equal(inspection.source, 'spotify');
  assert.equal(inspection.title, 'My Chill Playlist');
  assert.equal(inspection.entries.length, 2);
  assert.equal(inspection.entries[0].author, 'Artist A, Artist B');
  assert.equal(inspection.entries[0].trackKey, 'sp_1111111111111111111111');
  assert.equal(inspection.entries[1].index, 1);
  assert.equal(inspection.entries[1].thumbnail, null);

  const albumInspection = parseSpotifyEmbedCollectionHtml(plHtml, 'album', '1DFixLWuPkv3KT3TnV35m3');
  assert.equal(albumInspection.entries[0].thumbnail, 'https://i.scdn.co/image/cover');
});

test('SpotifyService expands short links, uses authenticated catalog client, and enriches embed playlist covers', async () => {
  const mockFetch = (async (input: string | URL) => {
    const url = String(input);
    if (url.includes('spotify.link/abc')) {
      return new Response(
        '<html><head><meta property="og:url" content="https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=1"></head></html>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    }
    if (url.includes('/oembed')) {
      return new Response(JSON.stringify({ title: 'Private Mix' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  const sp = new SpotifyService({
    fetchImpl: mockFetch,
    isClientReady: () => true,
    client: {
      async getContextTracks() {
        return [
          {
            uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
            name: 'Never Gonna Give You Up',
            artist_names: ['Rick Astley'],
            duration: 213000,
            album_cover_url: 'https://i.scdn.co/image/rick',
          },
        ];
      },
      async searchTracks(q) {
        return [
          {
            uri: 'spotify:track:7ouMYWpwJ422jRcDASZB7P',
            name: `Match for ${q}`,
            artist_names: ['Muse'],
            duration: 366000,
          },
        ];
      },
    },
  });

  const expanded = await sp.expandShortUrl('https://spotify.link/abc');
  assert.equal(expanded, 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT');

  const pl = await sp.inspectCollection('playlist', '37i9dQZF1DXcBWIGoYBM5M');
  assert.equal(pl.title, 'Private Mix');
  assert.equal(pl.entries.length, 1);
  assert.equal(pl.entries[0].trackKey, 'sp_4cOdK2wGLETKBW3PvgPWqT');

  const searchRes = await sp.searchTracks('Knights of Cydonia', 5);
  assert.equal(searchRes.length, 1);
  assert.equal(searchRes[0].title, 'Match for Knights of Cydonia');
  assert.equal(searchRes[0].trackKey, 'sp_7ouMYWpwJ422jRcDASZB7P');

  const embedPlaylistPayload = {
    props: {
      pageProps: {
        state: {
          data: {
            entity: {
              name: 'Playlist With Cover',
              coverArt: { sources: [{ url: 'https://i.scdn.co/image/playlist_cover', width: 640 }] },
              trackList: [
                { uri: 'spotify:track:1111111111111111111111', title: 'Song A', subtitle: 'A', duration: 180000 },
                { uri: 'spotify:track:2222222222222222222222', title: 'Song B', subtitle: 'B', duration: 200000 },
              ],
            },
          },
        },
      },
    },
  };
  const spEmbedOnly = new SpotifyService({
    isClientReady: () => false,
    fetchImpl: (async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/embed/playlist/')) {
        return new Response(
          `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(embedPlaylistPayload)}</script>`,
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      }
      if (url.includes('1111111111111111111111')) {
        return new Response(JSON.stringify({ thumbnail_url: 'https://i.scdn.co/image/song_a_cover' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('2222222222222222222222')) {
        return new Response(JSON.stringify({ thumbnail_url: 'https://i.scdn.co/image/song_b_cover' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch,
  });

  const enrichedPl = await spEmbedOnly.inspectCollection('playlist', '37i9dQZF1DXcBWIGoYBM5M');
  assert.equal(enrichedPl.entries[0].thumbnail, 'https://i.scdn.co/image/song_a_cover');
  assert.equal(enrichedPl.entries[1].thumbnail, 'https://i.scdn.co/image/song_b_cover');
});

test('Web API enforces playbackSourceMode, exposes unified Spotify cache & OAuth endpoints, and removes Connect cast routes', async () => {
  const root = createTempDir();
  const config = loadConfig({
    DATA_DIR: root,
    WEB_ADMIN_PASSWORD: 'admin-password',
    WEB_API_TOKEN: 'spotify-api-test-token-1234',
    SPOTIFY_ENABLED: 'false',
  });

  const db = new AppDatabase(config.dbPath);
  const binaries = new BinaryManager(config.binDir);
  const trackPayload = {
    props: {
      pageProps: {
        state: {
          data: {
            entity: {
              title: 'Web Spotify Song',
              artists: [{ name: 'Web Artist' }],
              duration: 190000,
            },
          },
        },
      },
    },
  };
  const spotifyService = new SpotifyService({
    fetchImpl: (async () =>
      new Response(
        `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(trackPayload)}</script>`,
        { status: 200, headers: { 'content-type': 'text/html' } },
      )) as typeof fetch,
  });
  const ytdlp = new YtDlpService(binaries, () => '', spotifyService);
  const fakeSpDownloader: AudioDownloader = {
    async downloadAudio(_url, dir, trackKey) {
      const filePath = path.join(dir, `${trackKey}.ogg`);
      const content = buildValidOggPayload(Buffer.alloc(2048 - 35, 5));
      fs.writeFileSync(filePath, content);
      return { filePath, fileSizeBytes: content.length };
    },
  };
  const cache = new CacheManager(db, config.cacheDir, ytdlp, null, {
    cacheDir: config.spotifyCacheDir,
    downloader: fakeSpDownloader,
  });
  const players = new PlayerManager(db, cache, ytdlp, binaries);
  const actionLogs = new ActionLogService(db);
  const panelManager = new ControlPanelManager(db, players);
  const presenceManager = new PresenceManager(db, players);

  const web = createWebServer({
    config,
    db,
    players,
    cache,
    ytdlp,
    actionLogs,
    panelManager,
    presenceManager,
    bot: {
      isReady: () => true,
      listGuildSummaries: () => [
        {
          id: 'g1',
          name: 'Guild 1',
          iconUrl: null,
          memberCount: 5,
          status: 'idle',
          voiceChannelId: null,
          voiceChannelName: null,
          currentTrackTitle: null,
          queueLength: 0,
          textChannels: [],
          voiceChannels: [],
          roles: [],
        },
      ],
      joinVoiceChannelById: async () => ({ channelName: 'Music' }),
    },
  });

  const port = await web.start(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeaders = {
    Authorization: 'Bearer spotify-api-test-token-1234',
    'Content-Type': 'application/json',
  };

  try {
    // Removed Spotify Connect cast endpoints return 404
    const connectRes = await fetch(`${baseUrl}/api/guilds/g1/spotify/connect`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(connectRes.status, 404);

    // Default mode is youtube -> Spotify URL is rejected
    const rejectRes = await fetch(`${baseUrl}/api/guilds/g1/player/resolve`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ query: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT' }),
    });
    assert.equal(rejectRes.status, 400);

    // Switch guild to spotify mode via Web API
    const putMode = await fetch(`${baseUrl}/api/guilds/g1/settings`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ playbackSourceMode: 'spotify' }),
    });
    assert.equal(putMode.status, 200);
    const updatedSettings = (await putMode.json()) as { playbackSourceMode: string };
    assert.equal(updatedSettings.playbackSourceMode, 'spotify');

    // Now Spotify URL resolves cleanly and YouTube URL is rejected
    const okSp = await fetch(`${baseUrl}/api/guilds/g1/player/resolve`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ query: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT' }),
    });
    assert.equal(okSp.status, 200);
    const spBody = (await okSp.json()) as { type: string; track: { source: string; trackKey: string; title: string } };
    assert.equal(spBody.type, 'track');
    assert.equal(spBody.track.source, 'spotify');
    assert.equal(spBody.track.trackKey, 'sp_4cOdK2wGLETKBW3PvgPWqT');
    assert.equal(spBody.track.title, 'Web Spotify Song');

    const rejectYt = await fetch(`${baseUrl}/api/guilds/g1/player/resolve`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ query: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }),
    });
    assert.equal(rejectYt.status, 400);

    // Independent Spotify cache endpoint works with trackKey & loudness metadata
    await cache.ensureCached({
      trackKey: 'sp_4cOdK2wGLETKBW3PvgPWqT',
      url: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
      title: 'Web Spotify Song',
      author: 'Web Artist',
      durationSec: 190,
      thumbnail: null,
    });
    const spCacheRes = await fetch(`${baseUrl}/api/spotify/cache`, { headers: authHeaders });
    assert.equal(spCacheRes.status, 200);
    const spCacheJson = (await spCacheRes.json()) as {
      fileCount: number;
      totalBytes: number;
      entries: Array<{ trackKey: string; isProtected: boolean }>;
    };
    assert.equal(spCacheJson.fileCount, 1);
    assert.equal(spCacheJson.totalBytes, 2048);
    assert.equal(spCacheJson.entries[0].trackKey, 'sp_4cOdK2wGLETKBW3PvgPWqT');

    const clearRes = await fetch(`${baseUrl}/api/spotify/cache/clear`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(clearRes.status, 200);
    const clearJson = (await clearRes.json()) as { removedCount: number; stats: { fileCount: number } };
    assert.equal(clearJson.removedCount, 1);
    assert.equal(clearJson.stats.fileCount, 0);

    const statusRes = await fetch(`${baseUrl}/api/spotify/status`, { headers: authHeaders });
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as { state: string; authUrl: string | null };
    assert.equal(statusJson.state, 'disabled');
    assert.equal(statusJson.authUrl, null);
  } finally {
    await web.stop();
    players.shutdownAll();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
