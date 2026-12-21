import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { BinaryManager } from '../src/audio/binaryManager.js';
import { CacheManager, type AudioDownloader } from '../src/audio/cacheManager.js';
import { GoLibrespotClient, type GoLibrespotEvent } from '../src/audio/goLibrespotClient.js';
import {
  SpotifyPcmBridge,
  buildGoLibrespotConfigYaml,
  parseDeviceAuthLogLine,
  parseTrackLoadErrorLogLine,
} from '../src/audio/goLibrespotManager.js';
import { PlayerManager } from '../src/audio/playerManager.js';
import {
  SpotifyService,
  parseSpotifyEmbedCollectionHtml,
  parseSpotifyEmbedTrackHtml,
} from '../src/audio/spotify.js';
import { SpotifyCacheService } from '../src/audio/spotifyCache.js';
import { SpotifyPlaybackCoordinator } from '../src/audio/spotifyPlayback.js';
import { YtDlpService, isTrackAllowedInMode, validateQueryForMode } from '../src/audio/ytdlp.js';
import { analyzeInputUrl } from '../src/audio/playlistUrl.js';
import { loadConfig } from '../src/config.js';
import { AppDatabase } from '../src/db/repositories.js';
import { ControlPanelManager } from '../src/discord/panelManager.js';
import { PresenceManager } from '../src/discord/presenceManager.js';
import { ActionLogService } from '../src/services/actionLogService.js';
import { createWebServer } from '../src/web/server.js';

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'discord-muse-spotify-test-'));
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

    // youtube mode: allows youtube & search, blocks spotify
    assert.equal(validateQueryForMode(ytAnalysis, 'youtube'), null);
    assert.equal(validateQueryForMode(searchAnalysis, 'youtube'), null);
    assert.ok(validateQueryForMode(spAnalysis, 'youtube')?.includes('YouTube 模式'));

    // spotify mode: allows spotify & search, blocks youtube URL
    assert.equal(validateQueryForMode(spAnalysis, 'spotify'), null);
    assert.equal(validateQueryForMode(searchAnalysis, 'spotify'), null);
    assert.ok(validateQueryForMode(ytAnalysis, 'spotify')?.includes('Spotify 模式'));

    // dual mode: allows both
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

test('Spotify cache is stored and cleared completely separately from YouTube cache', async () => {
  const root = createTempDir();
  const db = new AppDatabase(path.join(root, 'test.sqlite'), {
    cacheMaxSizeMb: 512,
    spotifyCacheEnabled: true,
    spotifyCacheMaxSizeMb: 256,
  });
  const ytCacheDir = path.join(root, 'cache');
  const spCacheDir = path.join(root, 'spotify-cache');

  let ytDownloadCalled = 0;
  const fakeDownloader: AudioDownloader = {
    async downloadAudio(_url, dir, trackKey) {
      ytDownloadCalled++;
      const filePath = path.join(dir, `${trackKey}.opus`);
      fs.writeFileSync(filePath, Buffer.alloc(4096, 1));
      return { filePath, fileSizeBytes: 4096 };
    },
  };

  const spCache = new SpotifyCacheService(db, spCacheDir);

  try {
    const ytCache = new CacheManager(db, ytCacheDir, fakeDownloader, null);

    // YouTube cache downloads YouTube track but skips Spotify track
    await ytCache.ensureCached({
      trackKey: 'yt_abc12345678',
      url: 'https://www.youtube.com/watch?v=abc12345678',
      title: 'YT Song',
      author: 'YT Author',
      durationSec: 120,
      thumbnail: null,
    });
    const spRes = await ytCache.ensureCached({
      trackKey: 'sp_4cOdK2wGLETKBW3PvgPWqT',
      url: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
      title: 'Spotify Song',
      author: 'Spotify Artist',
      durationSec: 213,
      thumbnail: null,
    });
    assert.equal(spRes, null);
    assert.equal(ytDownloadCalled, 1);

    // Seed encrypted cache files inside data/spotify-cache/ and associate metadata with active track
    spCache.observePlayingTrack({
      trackKey: 'sp_4cOdK2wGLETKBW3PvgPWqT',
      title: 'Spotify Song',
      author: 'Spotify Artist',
      durationSec: 213,
      url: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
    });
    fs.mkdirSync(path.join(spCacheDir, 'files'), { recursive: true });
    fs.writeFileSync(path.join(spCacheDir, 'files', 'chunk1.bin'), Buffer.alloc(8192, 9));
    fs.writeFileSync(path.join(spCacheDir, 'files', 'chunk2.bin'), Buffer.alloc(2048, 7));

    const spStats = spCache.getStats();
    assert.equal(spStats.enabled, true);
    assert.equal(spStats.maxBytes, 256 * 1024 * 1024);
    assert.equal(spStats.fileCount, 2);
    assert.equal(spStats.totalBytes, 10240);
    assert.equal(spStats.entries[0].title, 'Spotify Song');
    assert.equal(spStats.entries[0].author, 'Spotify Artist');

    // Individual file delete works and rejects path traversal
    assert.throws(() => spCache.deleteEntry('../cache/yt_abc12345678.opus'));
    assert.equal(spCache.deleteEntry('files/chunk2.bin'), true);
    assert.equal(spCache.getStats().fileCount, 1);

    // Clearing remaining Spotify cache does NOT remove YouTube cache
    const cleared = await spCache.clearCache();
    assert.equal(cleared.removedCount, 1);
    assert.equal(cleared.freedBytes, 8192);
    assert.equal(spCache.getStats().fileCount, 0);
    assert.ok(ytCache.getCachedEntry('yt_abc12345678'), 'YouTube cache must remain intact');

    // Global settings update persists separate Spotify cache quota
    const updatedGlobal = db.updateGlobalSettings({
      spotifyCacheEnabled: false,
      spotifyCacheMaxSizeMb: 768,
    });
    assert.equal(updatedGlobal.spotifyCacheEnabled, false);
    assert.equal(updatedGlobal.spotifyCacheMaxSizeMb, 768);
    assert.equal(updatedGlobal.cacheMaxSizeMb, 512);
  } finally {
    spCache.dispose();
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
  // Playlist entries without per-track art remain null before per-track oEmbed enrichment (albums share cover)
  assert.equal(inspection.entries[1].thumbnail, null);

  const albumInspection = parseSpotifyEmbedCollectionHtml(plHtml, 'album', '1DFixLWuPkv3KT3TnV35m3');
  assert.equal(albumInspection.entries[0].thumbnail, 'https://i.scdn.co/image/cover');
});

test('SpotifyService expands short links, uses go-librespot context tracks & catalog search', async () => {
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

  // Embed playlist fallback enriches each track with its own album cover via oEmbed instead of playlist cover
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

test('go-librespot YAML config generator, device_auth log parser, and REST client work properly', async () => {
  const yaml = buildGoLibrespotConfigYaml({
    deviceName: 'Discord Muse',
    bitrate: 320,
    fifoPath: '/app/data/spotify/audio.fifo',
    daemonPort: 3678,
    authMode: 'device_auth',
    cacheEnabled: true,
    cacheMaxSizeMb: 1024,
    cacheDir: '/app/data/spotify-cache',
  });
  assert.ok(yaml.includes('audio_backend: "pipe"'));
  assert.ok(yaml.includes('disable_autoplay: true'));
  assert.ok(yaml.includes('dir: "/app/data/spotify-cache"'));
  assert.ok(yaml.includes('size_limit: "1024MB"'));
  assert.ok(yaml.includes('search:\n  enabled: true'));

  const trackErr = parseTrackLoadErrorLogLine(
    'level=warning msg="skipping track: Spotify refused the audio key (code 2) for this playback context: spotify:track:5T33mYFJkVLsY2OzL6yTCt"',
  );
  assert.ok(trackErr);
  assert.equal(trackErr.uri, 'spotify:track:5T33mYFJkVLsY2OzL6yTCt');
  assert.equal(trackErr.code, 2);

  const parsed = parseDeviceAuthLogLine(
    'Please visit https://accounts.spotify.com/pair and enter code: AB12-CD34',
  );
  assert.ok(parsed);
  assert.equal(parsed.pairingUrl, 'https://accounts.spotify.com/pair');
  assert.equal(parsed.pairingCode, 'AB12-CD34');

  // Verify GoLibrespotClient against a real local HTTP mock server
  const calls: Array<{ method: string; url: string; body: string }> = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      calls.push({ method: req.method ?? '', url: req.url ?? '', body });
      if (req.url === '/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ username: 'premium_user', device_name: 'Discord Muse' }));
        return;
      }
      res.writeHead(204);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  try {
    const client = new GoLibrespotClient({ baseUrl: `http://127.0.0.1:${port}` });
    const status = await client.getStatus();
    assert.equal(status.username, 'premium_user');
    await client.play({ uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT' });
    await client.seek(45_000);
    await client.pause();
    assert.equal(calls.length, 4);
    assert.equal(calls[1].url, '/player/play');
    assert.ok(calls[1].body.includes('spotify:track:4cOdK2wGLETKBW3PvgPWqT'));
    assert.equal(calls[2].url, '/player/seek');
  } finally {
    server.close();
  }
});

test('SpotifyPcmBridge forwards PCM with safe drain when detached, and Coordinator enforces single-guild lease', async () => {
  const root = createTempDir();
  const db = new AppDatabase(path.join(root, 'test.sqlite'));
  db.updateGuildSettings('guild-A', { playbackSourceMode: 'spotify' });
  db.updateGuildSettings('guild-B', { playbackSourceMode: 'dual' });
  db.updateGuildSettings('guild-YT', { playbackSourceMode: 'youtube' });

  const upstream = new PassThrough();
  const bridge = new SpotifyPcmBridge(upstream);

  const received: Buffer[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _enc, cb) {
      received.push(Buffer.from(chunk));
      cb();
    },
  });

  // Bytes written while detached are safely discarded without error
  upstream.write(Buffer.from([1, 2, 3, 4]));
  assert.equal(received.length, 0);

  bridge.attachSink(sink);
  upstream.write(Buffer.from([5, 6, 7, 8]));
  await new Promise((r) => setImmediate(r));
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], Buffer.from([5, 6, 7, 8]));
  bridge.detachSink(sink);

  // Coordinator tests
  const fakeClient = Object.assign(new EventEmitter(), {
    playedUris: [] as string[],
    pausedCount: 0,
    resumedCount: 0,
    nextCount: 0,
    prevCount: 0,
    seeks: [] as number[],
    async play(params: { uri: string }) {
      this.playedUris.push(params.uri);
    },
    async pause() {
      this.pausedCount++;
    },
    async resume() {
      this.resumedCount++;
    },
    async next() {
      this.nextCount++;
    },
    async prev() {
      this.prevCount++;
    },
    async seek(ms: number) {
      this.seeks.push(ms);
    },
    async getStatus() {
      return { username: 'tester' };
    },
  });

  const trackErrorBus = new EventEmitter();
  const coordinator = new SpotifyPlaybackCoordinator({
    db,
    client: fakeClient,
    pcmBridge: bridge,
    isReady: () => true,
    minPlaySpacingMs: 0,
    code2RetryDelayMs: 20,
    subscribeTrackLoadErrors: (listener) => {
      trackErrorBus.on('err', listener);
      return () => trackErrorBus.off('err', listener);
    },
  });

  try {
    // YouTube-mode guild is rejected
    await assert.rejects(
      () => coordinator.startTrackForGuild('guild-YT', 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT'),
      /YouTube 模式/,
    );

    // Guild A starts queue track
    const handleA = await coordinator.startTrackForGuild(
      'guild-A',
      'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
    );
    assert.equal(coordinator.getActiveGuildId(), 'guild-A');
    assert.equal(coordinator.getActiveMode(), 'queue_track');
    assert.equal(fakeClient.playedUris[0], 'spotify:track:4cOdK2wGLETKBW3PvgPWqT');

    // Guild B is rejected while Guild A holds the single-account lease
    await assert.rejects(
      () => coordinator.startTrackForGuild('guild-B', 'https://open.spotify.com/track/7ouMYWpwJ422jRcDASZB7P'),
      /其他伺服器使用中/,
    );

    // WS not_playing event ends Guild A's PCM stream gracefully
    let streamEnded = false;
    handleA.stream.on('end', () => {
      streamEnded = true;
    });
    handleA.stream.resume();
    fakeClient.emit('event', {
      type: 'not_playing',
      data: { uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT' },
    } satisfies GoLibrespotEvent);
    await new Promise((r) => setImmediate(r));
    assert.equal(streamEnded, true);
    handleA.cleanup();
    assert.equal(coordinator.getActiveGuildId(), null);

    // Code 2 refusal retries once after short backoff, then ends stream cleanly on second refusal
    const handleRetry = await coordinator.startTrackForGuild(
      'guild-A',
      'https://open.spotify.com/track/5T33mYFJkVLsY2OzL6yTCt',
    );
    let retryEnded = false;
    handleRetry.stream.on('end', () => {
      retryEnded = true;
    });
    handleRetry.stream.resume();
    const playsBefore = fakeClient.playedUris.length;
    trackErrorBus.emit('err', {
      uri: 'spotify:track:5T33mYFJkVLsY2OzL6yTCt',
      code: 2,
      message: 'code 2',
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(fakeClient.playedUris.length, playsBefore + 1);
    assert.equal(retryEnded, false);
    trackErrorBus.emit('err', {
      uri: 'spotify:track:5T33mYFJkVLsY2OzL6yTCt',
      code: 2,
      message: 'code 2',
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(retryEnded, true);
    handleRetry.cleanup();

    // Guild B binds Connect Cast mode and receives live metadata + forwards next/prev
    let connectTrackTitle = '';
    coordinator.on('connectTrack', ({ track }) => {
      connectTrackTitle = track.title;
    });
    const connectHandle = await coordinator.bindConnectGuild('guild-B');
    assert.equal(coordinator.isConnectCastActive('guild-B'), true);

    fakeClient.emit('event', {
      type: 'metadata',
      data: {
        uri: 'spotify:track:7ouMYWpwJ422jRcDASZB7P',
        name: 'Knights of Cydonia',
        artist_names: ['Muse'],
        duration: 366000,
      },
    } satisfies GoLibrespotEvent);
    assert.equal(connectTrackTitle, 'Knights of Cydonia');

    await coordinator.nextForConnectGuild('guild-B');
    await coordinator.prevForConnectGuild('guild-B');
    assert.equal(fakeClient.nextCount, 1);
    assert.equal(fakeClient.prevCount, 1);

    connectHandle.cleanup();
    assert.equal(coordinator.isConnectCastActive('guild-B'), false);
  } finally {
    coordinator.dispose();
    bridge.dispose();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Web API enforces guild playbackSourceMode and exposes independent Spotify cache & status endpoints', async () => {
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
  const cache = new CacheManager(db, config.cacheDir, ytdlp, null);
  const spotifyCache = new SpotifyCacheService(db, config.spotifyCacheDir);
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
    spotifyCache,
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

    // Independent Spotify cache endpoint works without touching YouTube cache
    fs.writeFileSync(path.join(config.spotifyCacheDir, 'sample.cache'), Buffer.alloc(1024, 3));
    const spCacheRes = await fetch(`${baseUrl}/api/spotify/cache`, { headers: authHeaders });
    assert.equal(spCacheRes.status, 200);
    const spCacheJson = (await spCacheRes.json()) as { fileCount: number; totalBytes: number };
    assert.equal(spCacheJson.fileCount, 1);
    assert.equal(spCacheJson.totalBytes, 1024);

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
    const statusJson = (await statusRes.json()) as { state: string };
    assert.equal(statusJson.state, 'disabled');
  } finally {
    await web.stop();
    players.shutdownAll();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
