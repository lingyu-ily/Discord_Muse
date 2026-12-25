import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { BinaryManager } from '../src/audio/binaryManager.js';
import { CacheManager } from '../src/audio/cacheManager.js';
import { DefaultPlaylistSelector } from '../src/audio/defaultPlaylist.js';
import { GuildPlayer } from '../src/audio/guildPlayer.js';
import { PCM_FRAME_BYTES, type PcmMixerStream } from '../src/audio/pcmMixer.js';
import type { VoiceTransport } from '../src/audio/voiceTransport.js';
import { YtDlpService } from '../src/audio/ytdlp.js';
import { AppDatabase } from '../src/db/repositories.js';
import type { DefaultPlaylistTrack, Track } from '../src/types/music.js';

function makeDefaultTrackInput(i: number) {
  return {
    trackKey: `yt_def_${i}`,
    title: `Default Song ${i}`,
    author: `Artist ${i}`,
    url: `https://www.youtube.com/watch?v=def_${i}`,
    durationSec: 180 + i,
    thumbnail: `https://i.ytimg.com/vi/def_${i}/hqdefault.jpg`,
    source: 'youtube',
    addedById: 'u1',
    addedByName: 'Admin',
  };
}

function makeUserTrack(i: number): Track {
  return {
    id: `user-track-${i}`,
    trackKey: `yt_usr_${i}`,
    title: `User Song ${i}`,
    author: 'User Artist',
    url: `https://www.youtube.com/watch?v=usr_${i}`,
    durationSec: 150,
    thumbnail: null,
    source: 'youtube',
    requesterId: 'u2',
    requesterName: 'Listener',
    addedAt: Date.now(),
    cacheState: 'idle',
    cacheProgress: 0,
  };
}

function makeFakeSelectorTracks(count: number): DefaultPlaylistTrack[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `id-${i + 1}`,
    guildId: 'g1',
    playlistId: 'p1',
    position: i,
    trackKey: `yt_${i + 1}`,
    title: `Track ${i + 1}`,
    author: 'Artist',
    url: `https://www.youtube.com/watch?v=v${i + 1}`,
    durationSec: 200,
    thumbnail: null,
    source: 'youtube',
    addedById: 'u1',
    addedByName: 'Admin',
    addedAt: 1000 + i,
  }));
}

function attachMockVoiceConnection(player: GuildPlayer, humanCount: number): void {
  const anyPlayer = player as unknown as {
    transport: VoiceTransport;
    bindTransportEvents: (t: VoiceTransport) => void;
    voiceChannelId: string;
    voiceChannelName: string;
    emptyController: { setConnected: (connected: boolean, count: number) => void };
  };
  let destroyed = false;
  const mockTransport = Object.assign(new EventEmitter(), {
    channelId: 'vc-1',
    channelName: 'Music',
    waitUntilReady: async () => undefined,
    activate: () => undefined,
    attachMixer: () => undefined,
    stopAudio: () => undefined,
    pauseAudio: () => undefined,
    unpauseAudio: () => undefined,
    destroy: () => {
      destroyed = true;
    },
    isDestroyed: () => destroyed,
  }) as VoiceTransport;
  anyPlayer.transport = mockTransport;
  anyPlayer.bindTransportEvents(mockTransport);
  anyPlayer.voiceChannelId = 'vc-1';
  anyPlayer.voiceChannelName = 'Music';
  anyPlayer.emptyController.setConnected(true, humanCount);
}

test('Legacy playlists migrate in order, isolate guilds and persist selection across restarts', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-muse-defpl-db-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dbPath = path.join(root, 'test.sqlite');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE guild_settings (
      guild_id TEXT PRIMARY KEY, empty_channel_timeout_sec INTEGER DEFAULT 180,
      default_playlist_mode TEXT NOT NULL DEFAULT 'shuffle'
    );
    INSERT INTO guild_settings VALUES ('old', 90, 'sequential');
    CREATE TABLE guild_default_playlist_tracks (
      id TEXT PRIMARY KEY, guild_id TEXT, position INTEGER, track_key TEXT, title TEXT,
      author TEXT, url TEXT, duration_sec INTEGER, thumbnail TEXT, source TEXT,
      added_by_id TEXT, added_by_name TEXT, added_at INTEGER
    );
    INSERT INTO guild_default_playlist_tracks (id, guild_id, position, track_key, title, added_at)
      VALUES ('b', 'old', 1, 'second', 'B', 5), ('a', 'old', 0, 'first', 'A', 6);
  `);
  legacy.close();
  const migrated = new AppDatabase(dbPath);
  const original = migrated.getDefaultPlaylist('old');
  assert.equal(original.name, '預設歌單');
  assert.equal(migrated.getGuildSettings('old').defaultPlaylistMode, 'sequential');
  assert.deepEqual(migrated.listDefaultPlaylistTracks('old').map((t) => t.id), ['a', 'b']);
  const second = migrated.createDefaultPlaylist('old', '  第二份  ');
  assert.equal(second.name, '第二份');
  assert.throws(() => migrated.createDefaultPlaylist('old', '第二份'));
  assert.throws(() => migrated.deleteDefaultPlaylist('old', original.id));
  assert.throws(() => migrated.setActiveDefaultPlaylist('other', second.id));
  assert.throws(() => migrated.addDefaultPlaylistTracks('other', [makeDefaultTrackInput(1)], second.id));
  const fill = migrated.addDefaultPlaylistTracks('old',
    Array.from({ length: 501 }, (_, i) => makeDefaultTrackInput(i)), second.id);
  assert.equal(fill.added.length, 500);
  assert.equal(fill.rejectedLimit, 1);
  assert.equal(migrated.addDefaultPlaylistTracks('old', [makeDefaultTrackInput(1)]).added.length, 1);
  migrated.setActiveDefaultPlaylist('old', second.id);
  migrated.close();

  const reopened = new AppDatabase(dbPath);
  assert.equal(reopened.listDefaultPlaylists('old').length, 2);
  assert.equal(reopened.activeDefaultPlaylistId('old'), second.id);
  assert.equal(reopened.countDefaultPlaylistTracks('old'), 500);
  assert.equal(reopened.countDefaultPlaylistTracks('old', original.id), 3);
  reopened.deleteDefaultPlaylist('old', original.id);
  assert.equal(reopened.listDefaultPlaylistTracks('old', original.id).length, 0);
  assert.throws(() => reopened.deleteDefaultPlaylist('old', second.id));
  reopened.close();
});

test('AppDatabase supports default playlist CRUD, deduplication, reordering, and settings', () => {
  const db = new AppDatabase(':memory:');
  const guildId = 'guild-db-1';

  try {
    const initialSettings = db.getGuildSettings(guildId);
    assert.equal(initialSettings.defaultPlaylistEnabled, true);
    assert.equal(initialSettings.defaultPlaylistMode, 'shuffle');
    assert.equal(initialSettings.defaultPlaylistInterruptOnRequest, true);

    const updated = db.updateGuildSettings(guildId, {
      defaultPlaylistEnabled: false,
      defaultPlaylistMode: 'sequential',
      defaultPlaylistInterruptOnRequest: false,
    });
    assert.equal(updated.defaultPlaylistEnabled, false);
    assert.equal(updated.defaultPlaylistMode, 'sequential');
    assert.equal(updated.defaultPlaylistInterruptOnRequest, false);

    // Add 3 tracks + 1 duplicate
    const res1 = db.addDefaultPlaylistTracks(guildId, [
      makeDefaultTrackInput(1),
      makeDefaultTrackInput(2),
      makeDefaultTrackInput(3),
      makeDefaultTrackInput(2),
    ]);
    assert.equal(res1.added.length, 3);
    assert.equal(res1.skippedDuplicates, 1);
    assert.equal(db.countDefaultPlaylistTracks(guildId), 3);

    // Reorder: move index 2 -> index 0
    assert.equal(db.moveDefaultPlaylistTrack(guildId, 2, 0), true);
    let list = db.listDefaultPlaylistTracks(guildId);
    assert.deepEqual(
      list.map((t) => t.trackKey),
      ['yt_def_3', 'yt_def_1', 'yt_def_2'],
    );
    assert.deepEqual(
      list.map((t) => t.position),
      [0, 1, 2],
    );

    // Remove by index
    const removedOne = db.removeDefaultPlaylistTrackByIndex(guildId, 1);
    assert.equal(removedOne?.trackKey, 'yt_def_1');
    list = db.listDefaultPlaylistTracks(guildId);
    assert.deepEqual(
      list.map((t) => t.trackKey),
      ['yt_def_3', 'yt_def_2'],
    );
    assert.deepEqual(
      list.map((t) => t.position),
      [0, 1],
    );

    // Clear all
    const cleared = db.clearDefaultPlaylist(guildId);
    assert.equal(cleared, 2);
    assert.equal(db.countDefaultPlaylistTracks(guildId), 0);
  } finally {
    db.close();
  }
});

test('DefaultPlaylistSelector handles non-repeating shuffle cycles and sequential looping', () => {
  const tracks = makeFakeSelectorTracks(4);

  // Deterministic pseudo-random generator
  let seed = 42;
  const rng = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };

  const shuffleSelector = new DefaultPlaylistSelector(rng);
  const firstCycle: string[] = [];
  for (let i = 0; i < 4; i++) {
    const peeked = shuffleSelector.peekNext(tracks, 'shuffle');
    const consumed = shuffleSelector.consumeNext(tracks, 'shuffle');
    assert.ok(peeked && consumed);
    assert.equal(peeked.id, consumed.id, 'peekNext must match subsequent consumeNext');
    firstCycle.push(consumed.id);
  }
  assert.equal(new Set(firstCycle).size, 4, 'Every track must play once per shuffle cycle');

  // Second cycle must not start with the exact same track that ended the first cycle
  const firstOfSecondCycle = shuffleSelector.consumeNext(tracks, 'shuffle');
  assert.ok(firstOfSecondCycle);
  assert.notEqual(
    firstOfSecondCycle.id,
    firstCycle[firstCycle.length - 1],
    'Shuffle must avoid back-to-back repeat across cycle boundaries',
  );

  // Sequential mode loops cleanly in order and handles deletion
  const seqSelector = new DefaultPlaylistSelector();
  assert.equal(seqSelector.consumeNext(tracks, 'sequential')?.id, 'id-1');
  assert.equal(seqSelector.consumeNext(tracks, 'sequential')?.id, 'id-2');
  const trimmed = tracks.filter((t) => t.id !== 'id-3');
  assert.equal(seqSelector.consumeNext(trimmed, 'sequential')?.id, 'id-4');
  assert.equal(seqSelector.consumeNext(trimmed, 'sequential')?.id, 'id-1');
});

test('GuildPlayer plays default playlist when idle, honors interrupt/stop settings, isolates user queue, and trips error circuit breaker', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-muse-defpl-player-'));
  const db = new AppDatabase(path.join(root, 'test.sqlite'));
  db.updateGlobalSettings({ cacheEnabled: false });
  const binaries = new BinaryManager(path.join(root, 'bin'));
  const ytdlp = new YtDlpService(binaries, () => '');
  const cache = new CacheManager(db, path.join(root, 'cache'), ytdlp, null);
  const guildId = 'guild-player-1';

  db.updateGuildSettings(guildId, {
    defaultPlaylistEnabled: true,
    defaultPlaylistMode: 'sequential',
    defaultPlaylistInterruptOnRequest: true,
  });
  db.addDefaultPlaylistTracks(guildId, [makeDefaultTrackInput(1), makeDefaultTrackInput(2)]);

  const player = new GuildPlayer(guildId, db, cache, ytdlp, binaries);
  const startedTitles: string[] = [];

  // Stub startStreamForCurrent so tests don't spawn ffmpeg/yt-dlp
  const origStartStream = (player as unknown as { startStreamForCurrent: (seek: number) => Promise<void> }).startStreamForCurrent;
  (player as unknown as { startStreamForCurrent: (seek: number) => Promise<void> }).startStreamForCurrent =
    async function (this: GuildPlayer) {
      const cur = this.getCurrentTrack();
      if (cur) {
        startedTitles.push(cur.title);
        (this as unknown as { status: string }).status = 'playing';
      }
    };

  try {
    attachMockVoiceConnection(player, 2);

    db.updateGuildSettings(guildId, { defaultPlaylistEnabled: false });
    const disabledTarget = db.createDefaultPlaylist(guildId, '停用中');
    db.addDefaultPlaylistTracks(guildId, [makeDefaultTrackInput(5)], disabledTarget.id);
    const initialId = db.activeDefaultPlaylistId(guildId);
    player.selectDefaultPlaylist(disabledTarget.id);
    assert.equal(player.getCurrentTrack(), null);
    player.selectDefaultPlaylist(initialId);
    db.updateGuildSettings(guildId, { defaultPlaylistEnabled: true });

    // 1. Play next with empty queue -> automatically picks from default playlist
    await player.playNext();
    let snap = player.getSnapshot();
    assert.equal(snap.currentTrack?.title, 'Default Song 1');
    assert.equal(snap.playingDefaultPlaylist, true);
    assert.equal(snap.defaultPlaylistCount, 2);

    // Persisted queue must NOT store default playlist track as user currentTrack
    const persisted = db.loadGuildQueue(guildId);
    assert.equal(persisted?.currentTrack, null);

    const original = snap.activeDefaultPlaylistId;
    const alternate = db.createDefaultPlaylist(guildId, '其他');
    db.addDefaultPlaylistTracks(guildId, [makeDefaultTrackInput(3), makeDefaultTrackInput(4)], alternate.id);
    assert.equal(player.pause({ immediate: true }), true);
    assert.equal(player.selectDefaultPlaylist(alternate.id), true);
    assert.equal(player.getSnapshot().status, 'paused');
    assert.equal(player.getSnapshot().currentTrack?.title, 'Default Song 1');
    assert.equal(player.getSnapshot().activeDefaultPlaylistName, '其他');
    assert.equal(player.getProtectedTrackKeys().includes('yt_def_2'), false);
    player.resume();
    player.setLoopMode('track');
    await (player as any).handleTrackFinished();
    assert.equal(player.getSnapshot().currentTrack?.title, 'Default Song 3');
    assert.equal(player.getSnapshot().loopMode, 'track');
    player.setLoopMode('off');
    assert.equal(player.selectDefaultPlaylist(alternate.id), false);
    await player.playNext();
    assert.equal(player.getSnapshot().currentTrack?.title, 'Default Song 4');
    player.selectDefaultPlaylist(original);
    await player.playNext();
    assert.equal(player.getSnapshot().currentTrack?.title, 'Default Song 1');

    // 2. With interruptOnRequest = true, enqueuing a user track interrupts the default track immediately
    player.enqueue([makeUserTrack(1)]);
    await new Promise((r) => setTimeout(r, 20));
    snap = player.getSnapshot();
    assert.equal(snap.currentTrack?.title, 'User Song 1');
    assert.equal(snap.playingDefaultPlaylist, false);

    // 3. When user track finishes -> falls back to default playlist (Default Song 2)
    await player.playNext();
    snap = player.getSnapshot();
    assert.equal(snap.currentTrack?.title, 'Default Song 2');
    assert.equal(snap.playingDefaultPlaylist, true);

    // 4. With interruptOnRequest = false, enqueuing a user track keeps default track playing and queues user song
    db.updateGuildSettings(guildId, { defaultPlaylistInterruptOnRequest: false });
    player.enqueue([makeUserTrack(2)]);
    await new Promise((r) => setTimeout(r, 20));
    snap = player.getSnapshot();
    assert.equal(snap.currentTrack?.title, 'Default Song 2');
    assert.equal(snap.queue.length, 1);
    assert.equal(snap.queue[0].title, 'User Song 2');

    player.selectDefaultPlaylist(alternate.id);
    assert.equal(player.getSnapshot().currentTrack?.title, 'Default Song 2');
    assert.equal(player.getQueue()[0]?.title, 'User Song 2');
    await player.playNext();
    assert.equal(player.getSnapshot().currentTrack?.title, 'User Song 2');
    player.selectDefaultPlaylist(original);
    assert.equal(player.getSnapshot().currentTrack?.title, 'User Song 2');
    await player.playNext();
    assert.equal(player.getSnapshot().currentTrack?.title, 'Default Song 1');

    // 5. disconnect(false) while playing default playlist must NOT push default track into user queue
    await player.playNext();
    assert.equal(player.getSnapshot().playingDefaultPlaylist, true);
    player.disconnect(false);
    assert.equal(player.getQueue().length, 0, 'Default playlist track must not leak into user queue on disconnect');

    // 6. stop() suppresses default playlist autoplay until resume() / startDefaultPlaylist()
    attachMockVoiceConnection(player, 2);
    await player.playNext();
    assert.equal(player.getSnapshot().playingDefaultPlaylist, true);
    player.stop();
    snap = player.getSnapshot();
    assert.equal(snap.status, 'idle');
    assert.equal(snap.currentTrack, null);
    assert.equal(snap.defaultPlaylistSuppressed, true);

    player.selectDefaultPlaylist(alternate.id);
    assert.equal(player.getSnapshot().defaultPlaylistSuppressed, true);
    assert.equal(player.getCurrentTrack(), null);
    player.selectDefaultPlaylist(original);

    // playNext while suppressed stays idle
    await player.playNext();
    assert.equal(player.getSnapshot().currentTrack, null);

    // resume() lifts suppression and starts default playlist again
    assert.equal(player.resume(), true);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(player.getSnapshot().playingDefaultPlaylist, true);
    assert.equal(player.getSnapshot().defaultPlaylistSuppressed, false);

    // 7. Error circuit breaker prevents infinite loop when all default tracks fail
    (player as unknown as { startStreamForCurrent: (seek: number) => Promise<void> }).startStreamForCurrent =
      origStartStream;
    ytdlp.getDirectStreamUrl = async () => {
      throw new Error('simulated broken stream');
    };

    let limitHit = false;
    player.on('defaultPlaylistErrorLimit', () => {
      limitHit = true;
    });

    await player.playNext();
    assert.equal(limitHit, true, 'Circuit breaker must emit defaultPlaylistErrorLimit');
    assert.equal(player.getSnapshot().status, 'idle');
    assert.equal(player.getSnapshot().currentTrack, null);
    assert.ok(startedTitles.length >= 4);
  } finally {
    player.dispose();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function createStreamingMockConnection(player: GuildPlayer, humanCount: number): () => void {
  const anyPlayer = player as unknown as {
    transport: VoiceTransport;
    bindTransportEvents: (t: VoiceTransport) => void;
    voiceChannelId: string;
    voiceChannelName: string;
    emptyController: { setConnected: (connected: boolean, count: number) => void };
  };

  let destroyed = false;
  let paused = false;
  let activeMixer: PcmMixerStream | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const stopTimer = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    activeMixer = null;
  };

  const mockTransport = Object.assign(new EventEmitter(), {
    channelId: 'vc-stream-1',
    channelName: 'Music',
    waitUntilReady: async () => undefined,
    activate: () => undefined,
    attachMixer(mixer: PcmMixerStream) {
      stopTimer();
      activeMixer = mixer;
      paused = false;
      let emittedPlaying = false;
      timer = setInterval(() => {
        if (destroyed || paused || !activeMixer) return;
        const chunk = activeMixer.read(PCM_FRAME_BYTES) as Buffer | null;
        if (chunk && chunk.length > 0) {
          if (!emittedPlaying) {
            emittedPlaying = true;
            mockTransport.emit('playing');
          }
        } else if (activeMixer.readableEnded || activeMixer.destroyed) {
          stopTimer();
          mockTransport.emit('idle');
        }
      }, 20);
      timer.unref?.();
    },
    stopAudio() {
      stopTimer();
    },
    pauseAudio() {
      paused = true;
      mockTransport.emit('paused');
    },
    unpauseAudio() {
      paused = false;
      mockTransport.emit('playing');
    },
    destroy() {
      destroyed = true;
      stopTimer();
    },
    isDestroyed: () => destroyed,
  }) as VoiceTransport;

  anyPlayer.transport = mockTransport;
  anyPlayer.bindTransportEvents(mockTransport);
  anyPlayer.voiceChannelId = 'vc-stream-1';
  anyPlayer.voiceChannelName = 'Music';
  anyPlayer.emptyController.setConnected(true, humanCount);
  return () => stopTimer();
}

function createFakePcmStream(totalFrames: number, sampleValue = 8000): PassThrough {
  const stream = new PassThrough();
  const frame = Buffer.alloc(PCM_FRAME_BYTES);
  for (let i = 0; i < PCM_FRAME_BYTES; i += 2) {
    frame.writeInt16LE(sampleValue, i);
  }
  for (let f = 0; f < totalFrames; f++) {
    stream.write(Buffer.from(frame));
  }
  stream.end();
  return stream;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('Uncached user tracks and uncached next tracks are NOT skipped back to default playlist across transitions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-muse-uncached-reg-'));
  const db = new AppDatabase(path.join(root, 'test.sqlite'));
  db.updateGlobalSettings({ cacheEnabled: false });
  const binaries = new BinaryManager(path.join(root, 'bin'));
  const ytdlp = new YtDlpService(binaries, () => '');
  const cache = new CacheManager(db, path.join(root, 'cache'), ytdlp, null);
  const guildId = 'guild-uncached-1';

  db.updateGuildSettings(guildId, {
    defaultPlaylistEnabled: true,
    defaultPlaylistMode: 'sequential',
    defaultPlaylistInterruptOnRequest: true,
    trackFadeEnabled: false,
  });
  db.addDefaultPlaylistTracks(guildId, [makeDefaultTrackInput(1), makeDefaultTrackInput(2)]);

  const player = new GuildPlayer(guildId, db, cache, ytdlp, binaries);
  const unsub = createStreamingMockConnection(player, 2);

  // Track which inputs were spawned into FFmpeg
  const spawnedSources: string[] = [];
  const resolveDelayByKey = new Map<string, number>();
  const framesBySource = new Map<string, number>();
  const startupDelayBySource = new Map<string, number>();

  const anyPlayer = player as unknown as {
    resolveTrackInput: (
      track: Track,
      expectedGen: number,
      cacheWaitMs?: number,
    ) => Promise<{
      ok: true;
      data: { inputSource: string; isLocalFile: boolean; cachedEntry: null };
    } | { ok: false; cancelled: boolean }>;
    spawnFfmpegForInput: (
      resolved: { inputSource: string; isLocalFile: boolean; cachedEntry: null },
      seekSec: number,
    ) => { stdout: PassThrough; cleanup: () => void };
    playGeneration: number;
  };

  anyPlayer.resolveTrackInput = async (track, expectedGen) => {
    const delayMs = resolveDelayByKey.get(track.trackKey) ?? 0;
    if (delayMs > 0) {
      await sleep(delayMs);
    }
    if (expectedGen !== anyPlayer.playGeneration) {
      return { ok: false, cancelled: true };
    }
    return {
      ok: true,
      data: {
        inputSource: `fake://${track.trackKey}`,
        isLocalFile: false,
        cachedEntry: null,
      },
    };
  };

  anyPlayer.spawnFfmpegForInput = (resolved) => {
    spawnedSources.push(resolved.inputSource);
    const totalFrames = framesBySource.get(resolved.inputSource) ?? 200;
    const startupDelayMs = startupDelayBySource.get(resolved.inputSource) ?? 0;
    if (startupDelayMs > 0) {
      const delayed = new PassThrough();
      const timer = setTimeout(() => {
        if (!delayed.destroyed) {
          const frame = Buffer.alloc(PCM_FRAME_BYTES);
          for (let f = 0; f < totalFrames; f++) {
            delayed.write(Buffer.from(frame));
          }
          delayed.end();
        }
      }, startupDelayMs);
      return {
        stdout: delayed,
        cleanup: () => {
          clearTimeout(timer);
          delayed.destroy();
        },
      };
    }
    const stream = createFakePcmStream(totalFrames);
    return {
      stdout: stream,
      cleanup: () => stream.destroy(),
    };
  };

  try {
    // 1. Start playing cached Default Song 1 (real AudioPlayer enters Playing state)
    await player.playNext();
    await sleep(80);
    assert.equal(player.getSnapshot().currentTrack?.trackKey, 'yt_def_1');
    assert.equal(player.getSnapshot().status, 'playing');

    // 2. Enqueue a NEW UNCACHED user song taking 420ms to download/resolve + 220ms FFmpeg startup
    //    (Both exceed @discordjs/voice default 100ms maxMissedFrames!)
    const userTrack1 = makeUserTrack(1);
    resolveDelayByKey.set(userTrack1.trackKey, 420);
    startupDelayBySource.set(`fake://${userTrack1.trackKey}`, 220);

    player.enqueue([userTrack1]);
    await sleep(220);
    assert.equal(
      player.getSnapshot().currentTrack?.trackKey,
      userTrack1.trackKey,
      'User uncached track must stay current while resolving (>200ms), not skip back to default playlist',
    );
    assert.equal(player.getSnapshot().status, 'buffering');

    // Wait for resolution + delayed FFmpeg startup to finish
    await sleep(550);
    assert.equal(
      player.getSnapshot().currentTrack?.trackKey,
      userTrack1.trackKey,
      'User uncached track must still be playing after slow resolve + FFmpeg startup',
    );
    assert.equal(player.getSnapshot().status, 'playing');
    assert.equal(player.getSnapshot().playingDefaultPlaylist, false);
    assert.ok(spawnedSources.includes(`fake://${userTrack1.trackKey}`));

    // 3. Natural EOF of a default track followed by an uncached user song (interruptOnRequest = false)
    db.updateGuildSettings(guildId, { defaultPlaylistInterruptOnRequest: false });
    framesBySource.set('fake://yt_def_2', 6); // short default track (~120ms)
    await player.skip();
    await sleep(40);
    assert.equal(player.getSnapshot().currentTrack?.trackKey, 'yt_def_2');

    const userTrack2 = makeUserTrack(2);
    resolveDelayByKey.set(userTrack2.trackKey, 350);
    player.enqueue([userTrack2]);

    // Wait for Default Song 2 to reach natural EOF and User Song 2 to finish resolving
    await sleep(650);
    assert.equal(
      player.getSnapshot().currentTrack?.trackKey,
      userTrack2.trackKey,
      'Uncached queued track must play after natural EOF of default track without skipping',
    );
    assert.equal(player.getSnapshot().status, 'playing');

    // 4. Sequential fade-out interrupt where outgoing default track hits EOF BEFORE fade completes
    db.updateGuildSettings(guildId, {
      defaultPlaylistInterruptOnRequest: true,
      trackFadeEnabled: true,
      trackFadeMode: 'sequential',
      trackFadeSec: 1.5,
    });
    framesBySource.set('fake://yt_def_1', 6); // 120ms total -> will hit EOF well before 1.5s fade finishes
    await player.skip();
    await sleep(40);
    assert.equal(player.getSnapshot().currentTrack?.trackKey, 'yt_def_1');

    const userTrack3 = makeUserTrack(3);
    resolveDelayByKey.set(userTrack3.trackKey, 320);
    player.enqueue([userTrack3]);

    await sleep(520);
    assert.equal(
      player.getSnapshot().currentTrack?.trackKey,
      userTrack3.trackKey,
      'Sequential fade-out early EOF must not mis-skip the incoming uncached user track',
    );
    assert.equal(player.getSnapshot().status, 'playing');
  } finally {
    unsub();
    player.dispose();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Auto-crossfade discards stale candidates after playlist switches or user requests', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-muse-xfade-race-'));
  const db = new AppDatabase(path.join(root, 'test.sqlite'));
  db.updateGlobalSettings({ cacheEnabled: false });
  const binaries = new BinaryManager(path.join(root, 'bin'));
  const ytdlp = new YtDlpService(binaries, () => '');
  const cache = new CacheManager(db, path.join(root, 'cache'), ytdlp, null);
  const guildId = 'guild-xfade-race-1';

  db.updateGuildSettings(guildId, {
    defaultPlaylistEnabled: true,
    defaultPlaylistMode: 'sequential',
    defaultPlaylistInterruptOnRequest: false,
    trackFadeEnabled: true,
    trackFadeMode: 'crossfade',
    trackFadeSec: 1.0,
  });
  db.addDefaultPlaylistTracks(guildId, [makeDefaultTrackInput(1), makeDefaultTrackInput(2)]);

  const player = new GuildPlayer(guildId, db, cache, ytdlp, binaries);
  const unsub = createStreamingMockConnection(player, 2);

  const spawnedByTrackKey: Array<{ currentKey: string | undefined; source: string }> = [];
  const anyPlayer = player as unknown as {
    resolveTrackInput: (
      track: Track,
      expectedGen: number,
    ) => Promise<{
      ok: true;
      data: { inputSource: string; isLocalFile: boolean; cachedEntry: null };
    } | { ok: false; cancelled: boolean }>;
    spawnFfmpegForInput: (
      resolved: { inputSource: string; isLocalFile: boolean; cachedEntry: null },
      seekSec: number,
    ) => { stdout: PassThrough; cleanup: () => void };
    beginAutoCrossfade: (fromDeckId: number, targetFadeSec: number) => Promise<void>;
    activeDeckId: number | null;
    playGeneration: number;
  };

  let onResolvingDefault2: (() => void) | null = null;
  anyPlayer.resolveTrackInput = async (track, expectedGen) => {
    if (track.trackKey === 'yt_def_2') {
      onResolvingDefault2?.();
      await sleep(150);
    }
    if (expectedGen !== anyPlayer.playGeneration) {
      return { ok: false, cancelled: true };
    }
    return {
      ok: true,
      data: {
        inputSource: `fake://${track.trackKey}`,
        isLocalFile: false,
        cachedEntry: null,
      },
    };
  };

  anyPlayer.spawnFfmpegForInput = (resolved) => {
    spawnedByTrackKey.push({
      currentKey: player.getCurrentTrack()?.trackKey,
      source: resolved.inputSource,
    });
    const stream = createFakePcmStream(200);
    return {
      stdout: stream,
      cleanup: () => stream.destroy(),
    };
  };

  try {
    await player.playNext();
    await sleep(60);
    assert.equal(player.getSnapshot().currentTrack?.trackKey, 'yt_def_1');
    const deckId = anyPlayer.activeDeckId!;
    assert.ok(deckId !== null);

    // Even when both playlists share the next track key, reject the old resolved input.
    const original = db.activeDefaultPlaylistId(guildId);
    const other = db.createDefaultPlaylist(guildId, '跨歌單測試');
    db.addDefaultPlaylistTracks(guildId, [makeDefaultTrackInput(2)], other.id);
    onResolvingDefault2 = () => { player.selectDefaultPlaylist(other.id); };
    await anyPlayer.beginAutoCrossfade(deckId, 1.0);
    assert.equal(player.getCurrentTrack()?.trackKey, 'yt_def_1');
    assert.equal(spawnedByTrackKey.length, 1);
    player.selectDefaultPlaylist(original);
    // Start a fresh sequential cycle after switching back.
    await player.playNext();
    assert.equal(player.getCurrentTrack()?.trackKey, 'yt_def_1');

    // While auto-crossfade is resolving Default Song 2, user enqueues User Song 1 (with interrupt = false)
    const userTrack = makeUserTrack(1);
    onResolvingDefault2 = () => {
      player.enqueue([userTrack]);
    };

    await anyPlayer.beginAutoCrossfade(anyPlayer.activeDeckId!, 1.0);

    // Must NOT have committed Default Song 2 audio or consumed User Song 1 with mismatched audio
    assert.equal(player.getSnapshot().currentTrack?.trackKey, 'yt_def_1');
    assert.equal(player.getQueue().length, 1);
    assert.equal(player.getQueue()[0].trackKey, userTrack.trackKey);
    assert.equal(
      spawnedByTrackKey.some((s) => s.source === 'fake://yt_def_2'),
      false,
      'Stale pre-resolved default track audio must not be spawned',
    );
  } finally {
    unsub();
    player.dispose();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
