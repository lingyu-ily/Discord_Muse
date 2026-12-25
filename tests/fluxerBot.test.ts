import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BinaryManager } from '../src/audio/binaryManager.js';
import { CacheManager } from '../src/audio/cacheManager.js';
import { PlayerManager } from '../src/audio/playerManager.js';
import { YtDlpService } from '../src/audio/ytdlp.js';
import { loadConfig } from '../src/config.js';
import { AppDatabase } from '../src/db/repositories.js';
import { ControlPanelManager } from '../src/discord/panelManager.js';
import { PresenceManager } from '../src/discord/presenceManager.js';
import { parseFluxerCommand, parsePickerSelection } from '../src/fluxer/commandParser.js';
import { FLUXER_PANEL_REACTIONS, renderFluxerPlayerPanel } from '../src/fluxer/panelRenderer.js';
import { BotRegistry, type PlatformBotAdapter, type PlatformGuildSummary } from '../src/platform/botRegistry.js';
import { isFluxerGuildId, parseInternalGuildId, toInternalGuildId } from '../src/platform/guildKey.js';
import { ActionLogService } from '../src/services/actionLogService.js';
import { createWebServer } from '../src/web/server.js';

test('guildKey namespaces Fluxer guild IDs while preserving raw Discord IDs', () => {
  assert.equal(toInternalGuildId('discord', '12345'), '12345');
  assert.equal(toInternalGuildId('fluxer', '12345'), 'fluxer:12345');
  assert.equal(toInternalGuildId('fluxer', 'fluxer:12345'), 'fluxer:12345');

  assert.deepEqual(parseInternalGuildId('12345'), { platform: 'discord', rawGuildId: '12345' });
  assert.deepEqual(parseInternalGuildId('fluxer:12345'), { platform: 'fluxer', rawGuildId: '12345' });
  assert.equal(isFluxerGuildId('12345'), false);
  assert.equal(isFluxerGuildId('fluxer:12345'), true);
});

test('parseFluxerCommand handles custom prefix, aliases, and @mention triggers', () => {
  assert.deepEqual(parseFluxerCommand('!p https://youtu.be/abc', '!', '999'), {
    command: 'play',
    rawCommand: 'p',
    argsText: 'https://youtu.be/abc',
    args: ['https://youtu.be/abc'],
    triggeredByMention: false,
  });

  assert.deepEqual(parseFluxerCommand('<@999> sk 2', '!', '999'), {
    command: 'skip',
    rawCommand: 'sk',
    argsText: '2',
    args: ['2'],
    triggeredByMention: true,
  });

  assert.deepEqual(parseFluxerCommand('<@!999>', '!', '999'), {
    command: 'help',
    rawCommand: 'help',
    argsText: '',
    args: [],
    triggeredByMention: true,
  });

  assert.equal(parseFluxerCommand('hello world', '!', '999'), null);
  assert.deepEqual(parseFluxerCommand('?vol 80', '?', '999')?.command, 'volume');
});

test('parsePickerSelection supports single, multi, range, all, only, and cancel', () => {
  assert.deepEqual(parsePickerSelection('3', 10, { allowMultiple: false }), {
    kind: 'indices',
    indices: [2],
  });
  assert.deepEqual(parsePickerSelection('1, 3-5, 2', 10, { allowMultiple: true }), {
    kind: 'indices',
    indices: [0, 1, 2, 3, 4],
  });
  assert.deepEqual(parsePickerSelection('all', 10, { allowAll: true }), { kind: 'all' });
  assert.deepEqual(parsePickerSelection('only', 10, { allowOnly: true }), { kind: 'only' });
  assert.deepEqual(parsePickerSelection('cancel', 10), { kind: 'cancel' });
  assert.deepEqual(parsePickerSelection('99', 10), { kind: 'invalid' });
  assert.deepEqual(parsePickerSelection('1,2', 10, { allowMultiple: false }), { kind: 'invalid' });
});

test('renderFluxerPlayerPanel builds embed payload with queue, controls, and status', () => {
  const db = new AppDatabase(':memory:');
  const settings = db.getGuildSettings('fluxer:777');
  assert.deepEqual(settings.logSources, ['fluxer', 'web', 'system']);

  const payload = renderFluxerPlayerPanel(
    {
      guildId: 'fluxer:777',
      voiceChannelId: 'vc-1',
      voiceChannelName: 'Music Hall',
      humanCount: 3,
      status: 'playing',
      pausedByEmptyChannel: false,
      emptyLeaveAt: null,
      currentTrack: {
        id: 't1',
        trackKey: 'yt:abc',
        title: 'Test Song',
        author: 'Band',
        url: 'https://youtu.be/abc',
        durationSec: 200,
        thumbnail: 'https://img.example.com/1.jpg',
        source: 'youtube',
        requesterId: 'u1',
        requesterName: 'Bob',
        addedAt: Date.now(),
        cacheState: 'cached',
        cacheProgress: 100,
      },
      positionSec: 50,
      durationSec: 200,
      volume: 85,
      normalizeVolume: true,
      normalizeTargetLufs: -14,
      loopMode: 'queue',
      queue: [],
      historyCount: 1,
      playingDefaultPlaylist: false,
      defaultPlaylistEnabled: true,
      defaultPlaylistMode: 'shuffle',
      activeDefaultPlaylistId: 'p1',
      activeDefaultPlaylistName: '預設歌單',
      defaultPlaylistCount: 5,
      defaultPlaylistSuppressed: false,
      pauseFadeEnabled: true,
      pauseFadeSec: 0.8,
      trackFadeEnabled: false,
      trackFadeMode: 'sequential',
      trackFadeSec: 3,
      playbackSourceMode: 'dual',
      updatedAt: Date.now(),
    },
    settings,
    '!',
  );

  assert.equal(payload.embeds.length, 1);
  const json = payload.embeds[0].toJSON();
  assert.match(json.title ?? '', /正在播放/);
  assert.match(json.description ?? '', /Test Song/);
  assert.equal(FLUXER_PANEL_REACTIONS.length, 9);
  db.close();
});

test('Web API + BotRegistry supports concurrent Discord and Fluxer guilds with isolated settings/logs', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'muse-dual-web-'));
  const config = loadConfig({
    DATA_DIR: dir,
    WEB_ADMIN_PASSWORD: 'test-password',
    WEB_API_TOKEN: 'test-token',
    WEB_SESSION_SECRET: 'test-session-secret-at-least-16-chars',
  });
  const db = new AppDatabase(config.dbPath);
  const binaries = new BinaryManager(config.binDir);
  const ytdlp = new YtDlpService(binaries, () => '');
  const cache = new CacheManager(db, config.cacheDir, ytdlp, binaries);
  const players = new PlayerManager(db, cache, ytdlp, binaries);
  const actionLogs = new ActionLogService(db);
  const panelManager = new ControlPanelManager(db, players);
  const presenceManager = new PresenceManager(db, players);

  const deployedPanels: Array<{ platform: string; guildId: string; channelId: string }> = [];

  const makeMockAdapter = (
    platform: 'discord' | 'fluxer',
    guild: PlatformGuildSummary,
  ): PlatformBotAdapter => ({
    platform,
    isEnabled: () => true,
    isReady: () => true,
    getStatus: () => ({
      platform,
      enabled: true,
      ready: true,
      tag: `${platform}-bot#0001`,
      avatarUrl: null,
      guildCount: 1,
    }),
    start: async () => undefined,
    stop: async () => undefined,
    listGuildSummaries: () => [guild],
    joinVoiceChannelById: async () => ({ channelName: 'Voice 1' }),
    deployControlPanel: async (guildId, channelId) => {
      deployedPanels.push({ platform, guildId, channelId });
      db.updateGuildSettings(guildId, { controlChannelId: channelId, controlMessageId: 'msg-1' });
      return { messageId: 'msg-1' };
    },
    scheduleControlPanelRefresh: () => undefined,
    refreshPresence: () => undefined,
    sendLogMessage: async () => undefined,
  });

  const registry = new BotRegistry();
  registry.register(
    makeMockAdapter('discord', {
      id: '111',
      platform: 'discord',
      rawGuildId: '111',
      name: 'Discord Server',
      iconUrl: null,
      memberCount: 10,
      status: 'idle',
      voiceChannelId: null,
      voiceChannelName: null,
      currentTrackTitle: null,
      queueLength: 0,
      textChannels: [{ id: 'd-txt', name: 'music' }],
      voiceChannels: [{ id: 'd-vc', name: 'General', memberCount: 1 }],
      roles: [],
    }),
  );
  registry.register(
    makeMockAdapter('fluxer', {
      id: 'fluxer:111',
      platform: 'fluxer',
      rawGuildId: '111',
      name: 'Fluxer Server',
      iconUrl: null,
      memberCount: 5,
      status: 'idle',
      voiceChannelId: null,
      voiceChannelName: null,
      currentTrackTitle: null,
      queueLength: 0,
      textChannels: [{ id: 'f-txt', name: 'bot-music' }],
      voiceChannels: [{ id: 'f-vc', name: 'Lounge', memberCount: 2 }],
      roles: [],
    }),
  );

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
      listGuildSummaries: () => [],
      joinVoiceChannelById: async () => ({ channelName: 'General' }),
    },
    botRegistry: registry,
  });

  const port = await web.start(0, '127.0.0.1');
  t.after(async () => {
    players.shutdownAll();
    await web.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const headers = {
    Authorization: 'Bearer test-token',
    'Content-Type': 'application/json',
  };

  // Health & Bot endpoints report both platforms
  const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
  const health = (await healthRes.json()) as { discordReady: boolean; fluxerReady: boolean; platforms: unknown[] };
  assert.equal(health.discordReady, true);
  assert.equal(health.fluxerReady, true);
  assert.equal(health.platforms.length, 2);

  const guildsRes = await fetch(`http://127.0.0.1:${port}/api/guilds`, { headers });
  const guildsData = (await guildsRes.json()) as { guilds: PlatformGuildSummary[] };
  assert.equal(guildsData.guilds.length, 2);
  assert.deepEqual(
    guildsData.guilds.map((g) => `${g.platform}:${g.id}`),
    ['discord:111', 'fluxer:fluxer:111'],
  );

  // Updating settings on fluxer:111 does not touch Discord guild 111
  const putRes = await fetch(`http://127.0.0.1:${port}/api/guilds/${encodeURIComponent('fluxer:111')}/settings`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ defaultVolume: 75, logSources: ['fluxer', 'web'] }),
  });
  assert.equal(putRes.status, 200);
  assert.equal(db.getGuildSettings('fluxer:111').defaultVolume, 75);
  assert.equal(db.getGuildSettings('111').defaultVolume, 100);

  // Control panel deploy routes to Fluxer adapter
  const deployRes = await fetch(
    `http://127.0.0.1:${port}/api/guilds/${encodeURIComponent('fluxer:111')}/control-panel/deploy`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ channelId: 'f-txt' }),
    },
  );
  assert.equal(deployRes.status, 200);
  assert.deepEqual(deployedPanels, [
    { platform: 'fluxer', guildId: 'fluxer:111', channelId: 'f-txt' },
  ]);
});
