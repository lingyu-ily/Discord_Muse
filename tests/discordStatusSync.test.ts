import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { MessageFlags, RESTEvents } from 'discord.js';
import { AppDatabase } from '../src/db/repositories.js';
import { ControlPanelManager } from '../src/discord/panelManager.js';
import { PresenceManager } from '../src/discord/presenceManager.js';
import type { GuildPlayerSnapshot, Track } from '../src/types/music.js';

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function makeTrack(id: string, title: string, cacheProgress = 0): Track {
  return {
    id,
    trackKey: `yt_${id}`,
    title,
    author: 'Tester',
    url: `https://www.youtube.com/watch?v=${id}`,
    durationSec: 200,
    thumbnail: null,
    source: 'youtube',
    requesterId: 'u-1',
    requesterName: 'Alice',
    addedAt: 1_700_000_000_000,
    cacheState: cacheProgress >= 100 ? 'cached' : cacheProgress > 0 ? 'downloading' : 'idle',
    cacheProgress,
  };
}

function makeSnapshot(
  guildId: string,
  overrides: Partial<GuildPlayerSnapshot> = {},
): GuildPlayerSnapshot {
  return {
    guildId,
    voiceChannelId: 'vc-1',
    voiceChannelName: 'Music Room',
    humanCount: 2,
    status: 'playing',
    pausedByEmptyChannel: false,
    emptyLeaveAt: null,
    currentTrack: makeTrack('t1', 'Track One'),
    positionSec: 10,
    durationSec: 200,
    volume: 100,
    normalizeVolume: true,
    normalizeTargetLufs: -14,
    loopMode: 'off',
    queue: [],
    historyCount: 0,
    playingDefaultPlaylist: false,
    defaultPlaylistEnabled: false,
    defaultPlaylistMode: 'sequential',
    activeDefaultPlaylistId: 'default',
    activeDefaultPlaylistName: '預設清單',
    defaultPlaylistCount: 0,
    defaultPlaylistSuppressed: false,
    pauseFadeEnabled: false,
    pauseFadeSec: 0.5,
    trackFadeEnabled: false,
    trackFadeMode: 'crossfade',
    trackFadeSec: 2,
    playbackSourceMode: 'youtube',
    updatedAt: Date.now(),
    ...overrides,
  };
}

class FakePlayers extends EventEmitter {
  private readonly snaps = new Map<string, GuildPlayerSnapshot>();

  setSnapshot(snap: GuildPlayerSnapshot): void {
    this.snaps.set(snap.guildId, snap);
  }

  get(guildId: string) {
    const snap = this.snaps.get(guildId);
    if (!snap) return undefined;
    return {
      getSnapshot: () => this.snaps.get(guildId)!,
    };
  }

  getOrCreate(guildId: string) {
    if (!this.snaps.has(guildId)) {
      this.snaps.set(guildId, makeSnapshot(guildId));
    }
    return {
      getSnapshot: () => this.snaps.get(guildId)!,
    };
  }

  listSnapshots(): GuildPlayerSnapshot[] {
    return [...this.snaps.values()];
  }

  emitState(snap: GuildPlayerSnapshot): void {
    this.setSnapshot(snap);
    this.emit('stateUpdate', snap);
  }

  emitTick(snap: GuildPlayerSnapshot): void {
    this.setSnapshot(snap);
    this.emit('tick', snap);
  }
}

function payloadText(payload: any): string {
  const json = payload.components[0].toJSON();
  return JSON.stringify(json);
}

test('ControlPanelManager ignores cacheProgress-only stateUpdates without starving real track changes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());

  const guildId = 'g-cache';
  const channelId = 'ch-panel';
  db.updateGuildSettings(guildId, {
    controlChannelId: channelId,
    controlMessageId: 'msg-1',
  });

  const players = new FakePlayers();
  const panelManager = new ControlPanelManager(db, players as any);
  t.after(() => panelManager.detachClient());

  const edits: string[] = [];
  const rest = new EventEmitter();
  const fakeMsg = {
    id: 'msg-1',
    flags: { has: (f: MessageFlags) => f === MessageFlags.IsComponentsV2 },
    edit: async (payload: any) => {
      edits.push(payloadText(payload));
    },
    delete: async () => undefined,
    reactions: { cache: new Map(), removeAll: async () => undefined },
  };
  const fakeClient: any = {
    rest,
    channels: {
      fetch: async () => ({
        isTextBased: () => true,
        messages: { fetch: async () => fakeMsg },
        send: async () => fakeMsg,
      }),
    },
  };
  panelManager.attachClient(fakeClient);

  // Render initial Track A
  players.setSnapshot(makeSnapshot(guildId, { currentTrack: makeTrack('a', 'Song Alpha', 0) }));
  await panelManager.refreshControlPanel(guildId);
  assert.equal(edits.length, 1);
  assert.ok(edits[0].includes('Song Alpha'));

  // Advance past minEditIntervalMs so next structural update can fire promptly after 250ms debounce
  t.mock.timers.tick(1500);

  // Switch to Song Beta, then hammer cacheProgress every 100ms (< 250ms debounce)
  players.emitState(makeSnapshot(guildId, { currentTrack: makeTrack('b', 'Song Beta', 1) }));
  for (const pct of [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]) {
    t.mock.timers.tick(100);
    await flushMicrotasks();
    players.emitState(makeSnapshot(guildId, { currentTrack: makeTrack('b', 'Song Beta', pct) }));
  }

  // Must have updated promptly to Song Beta (not starved) and NOT spammed extra edits for cacheProgress
  assert.equal(edits.length, 2);
  assert.ok(edits[1].includes('Song Beta'));

  // Even after waiting longer, cacheProgress alone must not trigger another edit
  t.mock.timers.tick(2000);
  await flushMicrotasks();
  assert.equal(edits.length, 2);
});

test('ControlPanelManager enforces single-flight latest-wins coalescing while an edit waits on rate limit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());

  const guildId = 'g-coalesce';
  db.updateGuildSettings(guildId, {
    controlChannelId: 'ch-ctrl',
    controlMessageId: 'msg-1',
  });

  const players = new FakePlayers();
  const panelManager = new ControlPanelManager(db, players as any);
  t.after(() => panelManager.detachClient());

  const edits: string[] = [];
  let releaseFirstEdit!: () => void;
  let editIndex = 0;

  const fakeMsg = {
    id: 'msg-1',
    flags: { has: (f: MessageFlags) => f === MessageFlags.IsComponentsV2 },
    edit: async (payload: any) => {
      editIndex++;
      edits.push(payloadText(payload));
      if (editIndex === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstEdit = resolve;
        });
      }
    },
    delete: async () => undefined,
    reactions: { cache: new Map(), removeAll: async () => undefined },
  };
  panelManager.attachClient({
    rest: new EventEmitter(),
    channels: {
      fetch: async () => ({
        isTextBased: () => true,
        messages: { fetch: async () => fakeMsg },
        send: async () => fakeMsg,
      }),
    },
  } as any);

  // Trigger Track A -> starts Edit #1 and blocks (simulating REST rate-limit wait)
  players.emitState(makeSnapshot(guildId, { currentTrack: makeTrack('a', 'Track A'), positionSec: 1 }));
  t.mock.timers.tick(250);
  await flushMicrotasks();
  assert.equal(edits.length, 1);
  assert.ok(edits[0].includes('Track A'));

  // While Edit #1 is blocked for 5 seconds, Track B, C, D and 5 ticks all arrive
  t.mock.timers.tick(1000);
  players.emitState(makeSnapshot(guildId, { currentTrack: makeTrack('b', 'Track B'), positionSec: 2 }));
  players.emitTick(makeSnapshot(guildId, { currentTrack: makeTrack('b', 'Track B'), positionSec: 2 }));

  t.mock.timers.tick(1000);
  players.emitState(makeSnapshot(guildId, { currentTrack: makeTrack('c', 'Track C'), positionSec: 3 }));
  players.emitTick(makeSnapshot(guildId, { currentTrack: makeTrack('c', 'Track C'), positionSec: 3 }));

  t.mock.timers.tick(1000);
  players.emitState(makeSnapshot(guildId, { currentTrack: makeTrack('d', 'Track D'), positionSec: 4 }));
  for (let sec = 5; sec <= 7; sec++) {
    t.mock.timers.tick(1000);
    players.emitTick(makeSnapshot(guildId, { currentTrack: makeTrack('d', 'Track D'), positionSec: sec }));
  }
  await flushMicrotasks();

  // Single-flight guarantee: still only Edit #1 was ever sent to Discord REST
  assert.equal(edits.length, 1);

  // Release Edit #1 -> only ONE trailing edit should run after pacing cooldown, jumping straight to Track D
  releaseFirstEdit();
  await flushMicrotasks();
  assert.equal(edits.length, 1);

  t.mock.timers.tick(1200);
  await flushMicrotasks();
  assert.equal(edits.length, 2);
  assert.ok(edits[1].includes('Track D'));
  assert.ok(!edits[1].includes('Track B'));
  assert.ok(!edits[1].includes('Track C'));
});

test('ControlPanelManager maxWaitMs prevents debounce starvation during rapid structural bursts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());

  const guildId = 'g-maxwait';
  db.updateGuildSettings(guildId, {
    controlChannelId: 'ch-ctrl',
    controlMessageId: 'msg-1',
  });

  const players = new FakePlayers();
  const panelManager = new ControlPanelManager(db, players as any, {
    stateDebounceMs: 250,
    stateMaxWaitMs: 900,
    minEditIntervalMs: 1200,
  });
  t.after(() => panelManager.detachClient());

  const edits: string[] = [];
  const fakeMsg = {
    id: 'msg-1',
    flags: { has: (f: MessageFlags) => f === MessageFlags.IsComponentsV2 },
    edit: async (payload: any) => {
      edits.push(payloadText(payload));
    },
    delete: async () => undefined,
    reactions: { cache: new Map(), removeAll: async () => undefined },
  };
  panelManager.attachClient({
    rest: new EventEmitter(),
    channels: {
      fetch: async () => ({
        isTextBased: () => true,
        messages: { fetch: async () => fakeMsg },
        send: async () => fakeMsg,
      }),
    },
  } as any);

  // Spam volume changes every 150ms (< 250ms debounce) for 1050ms
  for (let i = 1; i <= 7; i++) {
    players.emitState(makeSnapshot(guildId, { volume: 100 + i * 5 }));
    t.mock.timers.tick(150);
    await flushMicrotasks();
  }

  // Must have flushed at maxWaitMs (900ms) even while updates kept arriving
  assert.equal(edits.length, 1);

  // After burst ends and minEditIntervalMs elapses, final volume (135%) is synced
  t.mock.timers.tick(1500);
  await flushMicrotasks();
  assert.equal(edits.length, 2);
  assert.ok(edits[1].includes('135%'));
});

test('ControlPanelManager preserves message on transient errors and recreates only on 10008 or legacy 50035', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());

  const guildId = 'g-errors';
  db.updateGuildSettings(guildId, {
    controlChannelId: 'ch-ctrl',
    controlMessageId: 'msg-orig',
  });

  const players = new FakePlayers();
  const panelManager = new ControlPanelManager(db, players as any);
  t.after(() => panelManager.detachClient());

  let mode: 'transient429' | 'ok' | 'missing10008' | 'legacy50035' | 'noAccess50013' = 'transient429';
  let deleteCalls = 0;
  let sendCalls = 0;
  const edits: string[] = [];

  const makeMsg = (id: string, isV2: boolean) => ({
    id,
    flags: { has: (f: MessageFlags) => isV2 && f === MessageFlags.IsComponentsV2 },
    edit: async (payload: any) => {
      if (mode === 'transient429') {
        const err: any = new Error('Too Many Requests');
        err.status = 429;
        err.retryAfter = 2500;
        throw err;
      }
      if (mode === 'legacy50035') {
        const err: any = new Error('Invalid Form Body');
        err.status = 400;
        err.code = 50035;
        throw err;
      }
      if (mode === 'noAccess50013') {
        const err: any = new Error('Missing Permissions');
        err.status = 403;
        err.code = 50013;
        throw err;
      }
      edits.push(payloadText(payload));
    },
    delete: async () => {
      deleteCalls++;
    },
    reactions: { cache: new Map(), removeAll: async () => undefined },
  });

  panelManager.attachClient({
    rest: new EventEmitter(),
    channels: {
      fetch: async () => ({
        isTextBased: () => true,
        messages: {
          fetch: async (id: string) => {
            if (mode === 'missing10008') {
              const err: any = new Error('Unknown Message');
              err.status = 404;
              err.code = 10008;
              throw err;
            }
            return makeMsg(id, mode !== 'legacy50035');
          },
        },
        send: async (payload: any) => {
          sendCalls++;
          edits.push(`SEND:${payloadText(payload)}`);
          return makeMsg(`msg-new-${sendCalls}`, true);
        },
      }),
    },
  } as any);

  // 1. Transient 429 must NOT delete or recreate panel; must auto-retry with latest state after retryAfter
  players.setSnapshot(makeSnapshot(guildId, { currentTrack: makeTrack('t1', 'First Song') }));
  await panelManager.refreshControlPanel(guildId);
  assert.equal(deleteCalls, 0);
  assert.equal(sendCalls, 0);
  assert.equal(db.getGuildSettings(guildId).controlMessageId, 'msg-orig');

  // Switch to Latest Song and recover before retry fires
  players.setSnapshot(makeSnapshot(guildId, { currentTrack: makeTrack('t2', 'Recovered Song') }));
  mode = 'ok';
  t.mock.timers.tick(2800);
  await flushMicrotasks();
  assert.equal(deleteCalls, 0);
  assert.equal(sendCalls, 0);
  assert.equal(edits.length, 1);
  assert.ok(edits[0].includes('Recovered Song'));

  // 2. Missing message (10008) recreates panel cleanly without calling delete
  mode = 'missing10008';
  await panelManager.refreshControlPanel(guildId);
  assert.equal(deleteCalls, 0);
  assert.equal(sendCalls, 1);
  assert.equal(db.getGuildSettings(guildId).controlMessageId, 'msg-new-1');

  // 3. Legacy non-V2 message failing conversion (50035) deletes old message and recreates clean V2 panel
  mode = 'legacy50035';
  await panelManager.refreshControlPanel(guildId);
  assert.equal(deleteCalls, 1);
  assert.equal(sendCalls, 2);
  assert.equal(db.getGuildSettings(guildId).controlMessageId, 'msg-new-2');

  // 4. Missing permissions (50013) must NOT delete or send
  mode = 'noAccess50013';
  await panelManager.refreshControlPanel(guildId);
  assert.equal(deleteCalls, 1);
  assert.equal(sendCalls, 2);
  assert.equal(db.getGuildSettings(guildId).controlMessageId, 'msg-new-2');
});

test('ControlPanelManager respects RESTEvents.RateLimited cooldown for control channel ticks', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());

  const guildId = 'g-rl';
  const channelId = 'ch-rl';
  db.updateGuildSettings(guildId, {
    controlChannelId: channelId,
    controlMessageId: 'msg-1',
  });

  const players = new FakePlayers();
  const panelManager = new ControlPanelManager(db, players as any);
  t.after(() => panelManager.detachClient());

  let editCount = 0;
  const rest = new EventEmitter();
  const fakeMsg = {
    id: 'msg-1',
    flags: { has: (f: MessageFlags) => f === MessageFlags.IsComponentsV2 },
    edit: async () => {
      editCount++;
    },
    delete: async () => undefined,
    reactions: { cache: new Map(), removeAll: async () => undefined },
  };
  panelManager.attachClient({
    rest,
    channels: {
      fetch: async () => ({
        isTextBased: () => true,
        messages: { fetch: async () => fakeMsg },
        send: async () => fakeMsg,
      }),
    },
  } as any);

  players.setSnapshot(makeSnapshot(guildId, { positionSec: 10 }));
  await panelManager.refreshControlPanel(guildId);
  assert.equal(editCount, 1);

  // Emit a 10-second rate limit on this control channel
  rest.emit(RESTEvents.RateLimited, {
    global: false,
    majorParameter: channelId,
    method: 'PATCH',
    route: '/channels/:id/messages/:id',
    retryAfter: 10_000,
    timeToReset: 10_000,
    scope: 'user',
    hash: 'h',
    limit: 5,
    sublimitTimeout: 0,
    url: '',
  });

  // At +6.5s (past normal 6s tick interval, still inside 10s rate-limit cooldown), tick must wait
  t.mock.timers.tick(6500);
  players.emitTick(makeSnapshot(guildId, { positionSec: 16 }));
  t.mock.timers.tick(200);
  await flushMicrotasks();
  assert.equal(editCount, 1);

  // Once past 10.25s cooldown, tick resumes editing
  t.mock.timers.tick(4000);
  players.emitTick(makeSnapshot(guildId, { positionSec: 20 }));
  t.mock.timers.tick(200);
  await flushMicrotasks();
  assert.equal(editCount, 2);
});

test('PresenceManager avoids cacheProgress starvation, serializes voice status clear, and paces Bot Presence', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());

  const guildId = 'g-pres';
  db.updateGuildSettings(guildId, { voiceStatusEnabled: true, voiceStatusTemplate: '🎵 {title}' });
  db.updateGlobalSettings({ rpcPresenceEnabled: true, rpcTemplate: '{title}' });

  const players = new FakePlayers();
  const presenceManager = new PresenceManager(db, players as any, {
    voiceDebounceMs: 800,
    voiceMinIntervalMs: 1500,
    presenceDebounceMs: 400,
    presenceWindowMs: 60_000,
    presenceMaxPerWindow: 4,
  });
  t.after(() => presenceManager.detachClient());

  const voicePuts: string[] = [];
  const presenceSets: string[] = [];
  let releasePut1!: () => void;
  let putIndex = 0;

  const rest: any = new EventEmitter();
  rest.put = async (_route: string, opts: { body: { status: string } }) => {
    putIndex++;
    voicePuts.push(opts.body.status);
    if (putIndex === 1) {
      await new Promise<void>((resolve) => {
        releasePut1 = resolve;
      });
    }
  };

  presenceManager.attachClient({
    rest,
    user: {
      setPresence: (data: any) => {
        presenceSets.push(data.activities?.[0]?.name ?? '__EMPTY__');
      },
    },
    guilds: { cache: new Map([[guildId, { name: 'Guild' }]]) },
  } as any);

  // 1. Voice status must not be starved by 200ms cacheProgress updates (< 800ms voiceDebounceMs)
  players.emitState(makeSnapshot(guildId, { currentTrack: makeTrack('s1', 'Song 1', 1) }));
  for (let i = 1; i <= 4; i++) {
    t.mock.timers.tick(200);
    await flushMicrotasks();
    players.emitState(makeSnapshot(guildId, { currentTrack: makeTrack('s1', 'Song 1', i * 20) }));
  }
  await flushMicrotasks();
  assert.deepEqual(voicePuts, ['🎵 Song 1']);

  // 2. While PUT #1 is in-flight, Song 2 arrives and then bot leaves voice channel -> must serialize & end cleared ('')
  players.emitState(makeSnapshot(guildId, { currentTrack: makeTrack('s2', 'Song 2') }));
  players.emit('voiceChannelLeft', { guildId, channelId: 'vc-1' });
  await flushMicrotasks();
  assert.equal(voicePuts.length, 1);

  releasePut1();
  await flushMicrotasks();
  t.mock.timers.tick(1600);
  await flushMicrotasks();
  assert.deepEqual(voicePuts, ['🎵 Song 1', '']);

  // 3. Bot Presence sliding window: rapid skips never exceed 4 updates per 60s and converge to latest track
  // Note: initial idle + Song 1 already used 2 slots; now switch across 6 more tracks spaced by 500ms
  for (let n = 3; n <= 8; n++) {
    t.mock.timers.tick(500);
    players.emitState(
      makeSnapshot(guildId, {
        voiceChannelId: null,
        currentTrack: makeTrack(`s${n}`, `Song ${n}`),
        updatedAt: Date.now(),
      }),
    );
  }
  t.mock.timers.tick(1000);
  await flushMicrotasks();

  // Strictly capped at presenceMaxPerWindow (4) inside the initial 60s window
  assert.equal(presenceSets.length, 4);

  // Once the 60s window rolls over, the latest track ('Song 8') is flushed automatically
  t.mock.timers.tick(60_000);
  await flushMicrotasks();
  assert.equal(presenceSets.at(-1), 'Song 8');

  // 4. detachClient cleans up listeners cleanly
  presenceManager.detachClient();
  assert.equal(rest.listenerCount(RESTEvents.RateLimited), 0);
});
