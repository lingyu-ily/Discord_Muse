import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { getVoiceConnection, VoiceConnectionStatus, type Networking, type VoiceConnection } from '@discordjs/voice';
import { BinaryManager } from '../src/audio/binaryManager.js';
import { CacheManager } from '../src/audio/cacheManager.js';
import { GuildPlayer } from '../src/audio/guildPlayer.js';
import { PCM_FRAME_BYTES } from '../src/audio/pcmMixer.js';
import { YtDlpService } from '../src/audio/ytdlp.js';
import { AppDatabase } from '../src/db/repositories.js';
import type { Track } from '../src/types/music.js';

function openTestAudio() {
  const stdout = new PassThrough();
  stdout.write(Buffer.alloc(PCM_FRAME_BYTES * 50));
  return { stdout, cleanup: () => stdout.destroy() };
}

function createPlayer(t: TestContext, guildId: string) {
  const root = mkdtempSync(path.join(tmpdir(), 'muse-voice-'));
  const db = new AppDatabase(':memory:');
  db.updateGlobalSettings({ cacheEnabled: false });
  const binaries = new BinaryManager(path.join(root, 'bin'));
  const ytdlp = new YtDlpService(binaries, () => '');
  const cache = new CacheManager(db, path.join(root, 'cache'), ytdlp);
  const player = new GuildPlayer(guildId, db, cache, ytdlp, binaries);
  t.mock.method(ytdlp, 'getDirectStreamUrl', async () => 'test-audio');
  const audioSource = player as unknown as { spawnFfmpegForInput: typeof openTestAudio };
  t.mock.method(audioSource, 'spawnFfmpegForInput', openTestAudio);
  t.after(() => {
    player.dispose();
    db.close();
    for (const dir of ['bin', 'tmp', 'cache']) rmdirSync(path.join(root, dir));
    rmdirSync(root);
  });
  return player;
}

function track(id: string): Track {
  return {
    id, trackKey: id, title: id, author: 'artist', url: 'https://example.com/audio',
    durationSec: 120, thumbnail: null, source: 'test', requesterId: 'user',
    requesterName: 'Listener', addedAt: 0, cacheState: 'idle', cacheProgress: 0,
  };
}

function startJoin(player: GuildPlayer, channelId: string) {
  const joined = player.join({
    channelId, channelName: channelId, humanCount: 1,
    adapterCreator: () => ({ sendPayload: () => true, destroy() {} }),
  });
  const connection = getVoiceConnection(player.guildId);
  assert.ok(connection);
  return { joined, connection };
}

// Drive the library's real state transitions and audio subscriptions without a Discord server.
function markReady(connection: VoiceConnection) {
  const state = connection.state;
  assert.ok('adapter' in state);
  const transport = Object.assign(new EventEmitter(), {
    state: {}, destroy() {}, setSpeaking() {}, dispatchAudio() {},
    prepareAudioPacket(packet: Buffer) { transport.emit('packet', packet); },
  });
  connection.state = { ...state, status: VoiceConnectionStatus.Ready, networking: transport as unknown as Networking };
  return transport;
}

test('repeated voice 521s are logged and another guild continues sending audio', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const player = createPlayer(t, 'affected');
  const peer = createPlayer(t, 'peer');
  const affected = startJoin(player, 'music');
  const healthy = startJoin(peer, 'radio');
  markReady(affected.connection);
  const transport = markReady(healthy.connection);
  await Promise.all([affected.joined, healthy.joined]);

  const nextPacket = () => once(transport, 'packet', { signal: AbortSignal.timeout(3_000) });
  const started = nextPacket();
  peer.enqueue([track('broadcast')]);
  await started;
  for (let i = 0; i < 2; i++) {
    affected.connection.emit('error', new Error('Unexpected server response: 521'));
  }
  assert.equal(errors.mock.callCount(), 2);
  for (const call of errors.mock.calls) {
    assert.match(call.arguments.join(' '), /guild=affected channel=music state=ready.*Unexpected server response: 521/);
  }
  assert.equal(player.getVoiceChannelId(), 'music');
  await nextPacket();
  assert.equal(peer.getSnapshot().status, 'playing');
});

test('a 521 during the initial join rejects that caller and cleans up once', async (t) => {
  t.mock.method(console, 'error', () => {});
  const player = createPlayer(t, 'initial');
  const left = t.mock.fn();
  player.on('voiceChannelLeft', left);
  const { joined, connection } = startJoin(player, 'music');
  connection.emit('error', new Error('Unexpected server response: 521'));
  await assert.rejects(joined, /無法連線至語音頻道：Unexpected server response: 521/);
  assert.equal(left.mock.callCount(), 1);
  assert.equal(player.getVoiceChannelId(), null);
  assert.equal(connection.state.status, VoiceConnectionStatus.Destroyed);
});

test('a recovered disconnect keeps the track, and a lasting disconnect requeues it once', async (t) => {
  const player = createPlayer(t, 'recover');
  const { joined, connection } = startJoin(player, 'music');
  const transport = markReady(connection);
  await joined;
  const playing = once(transport, 'packet', { signal: AbortSignal.timeout(3_000) });
  player.enqueue([track('first'), track('second')]);
  await playing;

  t.mock.timers.enable({ apis: ['setTimeout'] });
  connection.disconnect();
  connection.rejoin();
  markReady(connection);
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(5_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(player.getVoiceChannelId(), 'music');
  assert.equal(player.getCurrentTrack()?.id, 'first');
  assert.deepEqual(player.getQueue().map((item) => item.id), ['second']);

  connection.disconnect();
  t.mock.timers.tick(5_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(player.getVoiceChannelId(), null);
  assert.deepEqual(player.getQueue().map((item) => item.id), ['first', 'second']);
});

test('moving from an empty channel cancels its countdown before the new connection is ready', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const player = createPlayer(t, 'move-empty');
  const old = startJoin(player, 'old');
  markReady(old.connection);
  await old.joined;
  player.updateVoiceChannelMembers(0);
  const deadline = player.getSnapshot().emptyLeaveAt;
  assert.ok(deadline);
  t.mock.timers.tick(deadline - Date.now() - 100);

  const current = startJoin(player, 'new');
  assert.equal(player.getSnapshot().emptyLeaveAt, null);
  t.mock.timers.tick(101);
  assert.equal(player.getVoiceChannelId(), 'new');
  // Occupancy can change again before the new connection becomes ready.
  player.updateVoiceChannelMembers(0);
  markReady(current.connection);
  await current.joined;
  assert.equal(player.getSnapshot().humanCount, 0);
  assert.ok(player.getSnapshot().emptyLeaveAt);
});

for (const outcome of ['timeout', 'ready'] as const) {
  test(`a superseded join cannot affect its replacement after ${outcome}`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const player = createPlayer(t, 'switch');
    const old = startJoin(player, 'old');
    const subscribe = t.mock.method(old.connection, 'subscribe');
    // Resolve the old Ready wait before switching, but let its continuation run after the switch.
    if (outcome === 'ready') markReady(old.connection);
    const current = startJoin(player, 'new');
    markReady(current.connection);
    const rejected = assert.rejects(old.joined, outcome === 'timeout' ? /無法連線至語音頻道/ : /已取消/);
    await current.joined;
    if (outcome === 'timeout') t.mock.timers.tick(15_000);
    await rejected;
    assert.equal(subscribe.mock.callCount(), 0);
    assert.equal(player.getVoiceChannelId(), 'new');
    assert.equal(current.connection.state.status, VoiceConnectionStatus.Ready);
    assert.ok(current.connection.state.subscription);
  });
}
