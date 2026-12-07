import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BinaryManager } from '../src/audio/binaryManager.js';
import { CacheManager } from '../src/audio/cacheManager.js';
import { DefaultPlaylistSelector } from '../src/audio/defaultPlaylist.js';
import { GuildPlayer } from '../src/audio/guildPlayer.js';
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
    connection: { state: { status: string }; destroy: () => void };
    voiceChannelId: string;
    voiceChannelName: string;
    emptyController: { setConnected: (connected: boolean, count: number) => void };
  };
  anyPlayer.connection = {
    state: { status: 'ready' },
    destroy: () => undefined,
  };
  anyPlayer.voiceChannelId = 'vc-1';
  anyPlayer.voiceChannelName = 'Music';
  anyPlayer.emptyController.setConnected(true, humanCount);
}

test('AppDatabase supports default playlist CRUD, deduplication, reordering, and settings', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-muse-defpl-db-'));
  const db = new AppDatabase(path.join(root, 'test.sqlite'));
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
    fs.rmSync(root, { recursive: true, force: true });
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

    // 1. Play next with empty queue -> automatically picks from default playlist
    await player.playNext();
    let snap = player.getSnapshot();
    assert.equal(snap.currentTrack?.title, 'Default Song 1');
    assert.equal(snap.playingDefaultPlaylist, true);
    assert.equal(snap.defaultPlaylistCount, 2);

    // Persisted queue must NOT store default playlist track as user currentTrack
    const persisted = db.loadGuildQueue(guildId);
    assert.equal(persisted?.currentTrack, null);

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

    // Next track plays the queued user song
    await player.playNext();
    assert.equal(player.getSnapshot().currentTrack?.title, 'User Song 2');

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
