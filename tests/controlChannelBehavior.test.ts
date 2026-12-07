import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { GatewayIntentBits, MessageFlags, Partials } from 'discord.js';
import { BinaryManager } from '../src/audio/binaryManager.js';
import { CacheManager } from '../src/audio/cacheManager.js';
import { PlayerManager } from '../src/audio/playerManager.js';
import { YtDlpService } from '../src/audio/ytdlp.js';
import { loadConfig } from '../src/config.js';
import { AppDatabase } from '../src/db/repositories.js';
import { DiscordBot } from '../src/discord/bot.js';
import { ControlPanelManager } from '../src/discord/panelManager.js';
import { PresenceManager } from '../src/discord/presenceManager.js';
import { ActionLogService } from '../src/services/actionLogService.js';
import type { PlaylistInspection, Track } from '../src/types/music.js';

function createTestHarness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-muse-ctrl-test-'));
  const config = loadConfig({
    DATA_DIR: root,
    WEB_ADMIN_PASSWORD: 'test-password',
  });
  const db = new AppDatabase(config.dbPath);
  db.updateGlobalSettings({ cacheEnabled: false });
  const binaries = new BinaryManager(config.binDir);
  const ytdlp = new YtDlpService(binaries, () => '');
  const cache = new CacheManager(db, config.cacheDir, ytdlp, null);
  const players = new PlayerManager(db, cache, ytdlp, binaries);
  const actionLogs = new ActionLogService(db);
  const panelManager = new ControlPanelManager(db, players);
  const presenceManager = new PresenceManager(db, players);
  const bot = new DiscordBot(
    config,
    db,
    players,
    cache,
    ytdlp,
    actionLogs,
    panelManager,
    presenceManager,
  );

  const cleanup = () => {
    players.shutdownAll();
    void bot.stop();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  };

  return { root, config, db, ytdlp, players, panelManager, bot, cleanup };
}

function makeFakeTrack(title = 'Test Track'): Track {
  return {
    id: 'track-1',
    trackKey: 'yt_abc123',
    title,
    author: 'Tester',
    url: 'https://www.youtube.com/watch?v=abc123',
    durationSec: 185,
    thumbnail: null,
    source: 'youtube',
    requesterId: 'user-1',
    requesterName: 'Alice',
    addedAt: Date.now(),
    cacheState: 'idle',
    cacheProgress: 0,
  };
}

function makeFakePlaylist(): PlaylistInspection {
  return {
    id: 'PL123',
    title: 'Chill Mix',
    url: 'https://www.youtube.com/watch?v=abc123&list=PL123',
    source: 'youtube',
    currentVideoId: 'abc123',
    currentEntryIndex: 0,
    totalCount: 2,
    entries: [
      {
        index: 0,
        trackKey: 'yt_abc123',
        title: 'Track One',
        author: 'Artist A',
        url: 'https://www.youtube.com/watch?v=abc123',
        durationSec: 200,
        thumbnail: null,
      },
      {
        index: 1,
        trackKey: 'yt_def456',
        title: 'Track Two',
        author: 'Artist B',
        url: 'https://www.youtube.com/watch?v=def456',
        durationSec: 210,
        thumbnail: null,
      },
    ],
  };
}

function makeFakeControlMessage(options: {
  guildId: string;
  channelId: string;
  content: string;
  inVoice?: boolean;
}) {
  let sourceDeleted = false;
  const sentMessages: Array<{
    payload: any;
    deleted: boolean;
    delete: () => Promise<void>;
    flags: { has: (flag: MessageFlags) => boolean };
  }> = [];

  const channel = {
    id: options.channelId,
    send: async (payload: any) => {
      const sent = {
        payload,
        deleted: false,
        flags: { has: (flag: MessageFlags) => flag === MessageFlags.IsComponentsV2 },
        delete: async () => {
          sent.deleted = true;
        },
      };
      sentMessages.push(sent);
      return sent;
    },
  };

  const voiceChannel = options.inVoice
    ? {
        id: 'vc-1',
        name: 'Music Room',
        members: new Map([['user-1', { user: { bot: false } }]]),
      }
    : null;

  const message: any = {
    content: options.content,
    author: { id: 'user-1', username: 'alice', bot: false },
    guild: { id: options.guildId, voiceAdapterCreator: {} },
    member: {
      displayName: 'Alice',
      guild: { id: options.guildId, voiceAdapterCreator: {} },
      voice: { channel: voiceChannel },
    },
    channel,
    delete: async () => {
      sourceDeleted = true;
    },
  };

  return {
    message,
    sentMessages,
    isSourceDeleted: () => sourceDeleted,
  };
}

test('SQLite migration adds control_panel_remove_reactions with default true on legacy DB', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-muse-migration-'));
  const dbPath = path.join(root, 'legacy.sqlite');

  try {
    // Simulate legacy schema before control_panel_remove_reactions existed
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE guild_settings (
        guild_id TEXT PRIMARY KEY,
        control_channel_id TEXT,
        control_message_id TEXT,
        control_channel_direct_request INTEGER NOT NULL DEFAULT 1,
        action_reply_mode TEXT NOT NULL DEFAULT 'ephemeral',
        action_reply_delete_sec INTEGER NOT NULL DEFAULT 10,
        log_channel_id TEXT,
        log_enabled INTEGER NOT NULL DEFAULT 0,
        log_sources_json TEXT NOT NULL DEFAULT '["discord","web","system"]',
        empty_channel_timeout_sec INTEGER NOT NULL DEFAULT 180,
        auto_resume_on_rejoin INTEGER NOT NULL DEFAULT 1,
        voice_status_enabled INTEGER NOT NULL DEFAULT 1,
        voice_status_template TEXT NOT NULL DEFAULT '🎵 {title}',
        default_volume INTEGER NOT NULL DEFAULT 100,
        normalize_volume INTEGER NOT NULL DEFAULT 1,
        normalize_target_lufs REAL NOT NULL DEFAULT -14,
        max_queue_size INTEGER NOT NULL DEFAULT 500,
        dj_role_id TEXT
      );
      INSERT INTO guild_settings (guild_id, control_channel_id) VALUES ('g-legacy', 'ch-1');
    `);
    legacy.close();

    const db = new AppDatabase(dbPath);
    try {
      const migrated = db.getGuildSettings('g-legacy');
      assert.equal(migrated.controlChannelId, 'ch-1');
      assert.equal(migrated.controlPanelRemoveReactions, true);

      const disabled = db.updateGuildSettings('g-legacy', { controlPanelRemoveReactions: false });
      assert.equal(disabled.controlPanelRemoveReactions, false);

      const reenabled = db.updateGuildSettings('g-legacy', { controlPanelRemoveReactions: true });
      assert.equal(reenabled.controlPanelRemoveReactions, true);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Control channel direct link stays visible and deletes together with notice', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const harness = createTestHarness();
  const { db, ytdlp, players, bot, cleanup } = harness;

  try {
    const guildId = 'g-direct';
    const channelId = 'ch-ctrl';
    db.updateGuildSettings(guildId, {
      controlChannelId: channelId,
      controlChannelDirectRequest: true,
      actionReplyDeleteSec: 6,
    });

    const player = players.getOrCreate(guildId);
    (player as any).getVoiceChannelId = () => 'vc-1';
    (player as any).enqueue = (tracks: Track[]) => ({ added: tracks, rejectedCount: 0 });
    ytdlp.resolveSingleTrack = async () => makeFakeTrack('Synced Song');

    // 1. Single track success -> deleted together after 6s (min(10, actionReplyDeleteSec))
    const okCase = makeFakeControlMessage({
      guildId,
      channelId,
      content: 'https://www.youtube.com/watch?v=abc123',
      inVoice: true,
    });
    await bot.handleControlChannelMessage(okCase.message);

    assert.equal(okCase.sentMessages.length, 1);
    assert.equal(okCase.isSourceDeleted(), false, 'User link message should remain until notice expires');
    assert.equal(okCase.sentMessages[0].deleted, false);

    t.mock.timers.tick(5999);
    assert.equal(okCase.isSourceDeleted(), false);
    assert.equal(okCase.sentMessages[0].deleted, false);

    t.mock.timers.tick(1);
    assert.equal(okCase.isSourceDeleted(), true, 'User link message should delete with notice');
    assert.equal(okCase.sentMessages[0].deleted, true, 'Notice message should delete on timer');

    // 2. Error case (user not in voice channel) -> deleted together after 8s
    const errCase = makeFakeControlMessage({
      guildId,
      channelId,
      content: 'https://www.youtube.com/watch?v=abc123',
      inVoice: false,
    });
    await bot.handleControlChannelMessage(errCase.message);

    assert.equal(errCase.sentMessages.length, 1);
    assert.equal(errCase.isSourceDeleted(), false);
    assert.equal(errCase.sentMessages[0].deleted, false);

    t.mock.timers.tick(8000);
    assert.equal(errCase.isSourceDeleted(), true);
    assert.equal(errCase.sentMessages[0].deleted, true);

    // 3. Blank content (e.g. image-only message) -> deleted immediately since no notice is sent
    const blankCase = makeFakeControlMessage({
      guildId,
      channelId,
      content: '   ',
      inVoice: true,
    });
    await bot.handleControlChannelMessage(blankCase.message);
    assert.equal(blankCase.sentMessages.length, 0);
    assert.equal(blankCase.isSourceDeleted(), true);
  } finally {
    cleanup();
  }
});

test('Control channel playlist picker deletes source link together on confirm, cancel, and timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const harness = createTestHarness();
  const { db, ytdlp, players, bot, cleanup } = harness;

  try {
    const guildId = 'g-playlist';
    const channelId = 'ch-ctrl';
    db.updateGuildSettings(guildId, {
      controlChannelId: channelId,
      controlChannelDirectRequest: true,
    });

    const player = players.getOrCreate(guildId);
    (player as any).getVoiceChannelId = () => 'vc-1';
    (player as any).enqueue = (tracks: Track[]) => ({ added: tracks, rejectedCount: 0 });
    ytdlp.inspectPlaylist = async () => makeFakePlaylist();

    const extractButtonCustomId = (payload: any, prefix: string): string => {
      const json = payload.components[0].toJSON();
      for (const child of json.components ?? []) {
        for (const sub of child.components ?? []) {
          if (typeof sub.custom_id === 'string' && sub.custom_id.startsWith(prefix)) {
            return sub.custom_id;
          }
        }
      }
      throw new Error(`Button with prefix ${prefix} not found`);
    };

    // Case A: Confirm selection -> both picker and source message delete after 6s
    const confirmCase = makeFakeControlMessage({
      guildId,
      channelId,
      content: 'https://www.youtube.com/watch?v=abc123&list=PL123',
      inVoice: true,
    });
    await bot.handleControlChannelMessage(confirmCase.message);
    assert.equal(confirmCase.sentMessages.length, 1);
    assert.equal(confirmCase.isSourceDeleted(), false);

    const confirmCustomId = extractButtonCustomId(confirmCase.sentMessages[0].payload, 'plpick:current:');
    let confirmUpdated = false;
    await (bot as any).handleInteraction({
      isChatInputCommand: () => false,
      isButton: () => true,
      isStringSelectMenu: () => false,
      isModalSubmit: () => false,
      isRepliable: () => true,
      customId: confirmCustomId,
      guildId,
      channelId,
      user: { id: 'user-1', username: 'alice' },
      message: confirmCase.sentMessages[0],
      update: async () => {
        confirmUpdated = true;
      },
    });
    assert.equal(confirmUpdated, true);
    assert.equal(confirmCase.isSourceDeleted(), false);
    assert.equal(confirmCase.sentMessages[0].deleted, false);

    t.mock.timers.tick(6000);
    assert.equal(confirmCase.isSourceDeleted(), true, 'Source message should delete with confirmed picker');
    assert.equal(confirmCase.sentMessages[0].deleted, true, 'Confirmed picker should delete after 6s');

    // Case B: Cancel selection -> both picker and source message delete after 6s
    const cancelCase = makeFakeControlMessage({
      guildId,
      channelId,
      content: 'https://www.youtube.com/watch?v=abc123&list=PL123',
      inVoice: true,
    });
    await bot.handleControlChannelMessage(cancelCase.message);
    assert.equal(cancelCase.sentMessages.length, 1);

    const cancelCustomId = extractButtonCustomId(cancelCase.sentMessages[0].payload, 'plpick:cancel:');
    let cancelUpdated = false;
    await (bot as any).handleInteraction({
      isChatInputCommand: () => false,
      isButton: () => true,
      isStringSelectMenu: () => false,
      isModalSubmit: () => false,
      isRepliable: () => true,
      customId: cancelCustomId,
      guildId,
      channelId,
      user: { id: 'user-1', username: 'alice' },
      message: cancelCase.sentMessages[0],
      update: async () => {
        cancelUpdated = true;
      },
    });
    assert.equal(cancelUpdated, true);
    assert.equal(cancelCase.isSourceDeleted(), false);
    assert.equal(cancelCase.sentMessages[0].deleted, false);

    t.mock.timers.tick(6000);
    assert.equal(cancelCase.isSourceDeleted(), true, 'Source message should delete with cancelled picker');
    assert.equal(cancelCase.sentMessages[0].deleted, true, 'Cancelled picker should delete after 6s');

    // Case C: Unattended picker -> both picker and source message delete after 120s
    const timeoutCase = makeFakeControlMessage({
      guildId,
      channelId,
      content: 'https://www.youtube.com/watch?v=abc123&list=PL123',
      inVoice: true,
    });
    await bot.handleControlChannelMessage(timeoutCase.message);
    t.mock.timers.tick(119_999);
    assert.equal(timeoutCase.isSourceDeleted(), false);
    assert.equal(timeoutCase.sentMessages[0].deleted, false);

    t.mock.timers.tick(1);
    assert.equal(timeoutCase.isSourceDeleted(), true, 'Source message should delete on picker timeout');
    assert.equal(timeoutCase.sentMessages[0].deleted, true, 'Timed-out picker should delete after 120s');
  } finally {
    cleanup();
  }
});

test('Control panel reaction removal respects guild setting, partials, and panel refresh sweep', async () => {
  const harness = createTestHarness();
  const { db, panelManager, bot, cleanup } = harness;

  try {
    // Verify bot client is configured for partial reactions
    assert.ok(bot.client.options.intents.has(GatewayIntentBits.GuildMessageReactions));
    assert.ok(bot.client.options.partials?.includes(Partials.Message));
    assert.ok(bot.client.options.partials?.includes(Partials.Channel));
    assert.ok(bot.client.options.partials?.includes(Partials.Reaction));

    const guildId = 'g-react';
    const channelId = 'ch-panel';
    const controlMsgId = 'msg-panel';
    db.updateGuildSettings(guildId, {
      controlChannelId: channelId,
      controlMessageId: controlMsgId,
      controlPanelRemoveReactions: true,
    });

    // 1. Enabled: reaction on partial control panel message is removed
    let removedCount = 0;
    const makeReaction = (msgId: string, chId = channelId) => ({
      partial: true,
      message: {
        partial: true,
        guildId,
        channelId: chId,
        id: msgId,
      },
      remove: async () => {
        removedCount++;
      },
    });

    await bot.handleControlPanelReaction(makeReaction(controlMsgId) as any, { id: 'user-1' } as any);
    assert.equal(removedCount, 1);

    // 2. Reaction on a different message in same channel is NOT removed
    await bot.handleControlPanelReaction(makeReaction('msg-other') as any, { id: 'user-1' } as any);
    assert.equal(removedCount, 1);

    // 3. Disabled setting: reaction on control panel is NOT removed
    db.updateGuildSettings(guildId, { controlPanelRemoveReactions: false });
    await bot.handleControlPanelReaction(makeReaction(controlMsgId) as any, { id: 'user-1' } as any);
    assert.equal(removedCount, 1);

    // 4. Panel refresh sweeps leftover reactions only when setting is enabled
    let removeAllCalls = 0;
    const fakeFetchedMessage = {
      id: controlMsgId,
      flags: { has: (f: MessageFlags) => f === MessageFlags.IsComponentsV2 },
      edit: async () => undefined,
      delete: async () => undefined,
      reactions: {
        cache: new Map([['👍', {}]]),
        removeAll: async () => {
          removeAllCalls++;
        },
      },
    };
    const fakeClient = {
      channels: {
        fetch: async () => ({
          isTextBased: () => true,
          messages: { fetch: async () => fakeFetchedMessage },
          send: async () => fakeFetchedMessage,
        }),
      },
    };
    panelManager.attachClient(fakeClient as any);

    await panelManager.refreshControlPanel(guildId);
    assert.equal(removeAllCalls, 0, 'Should not sweep reactions while setting is disabled');

    db.updateGuildSettings(guildId, { controlPanelRemoveReactions: true });
    await panelManager.refreshControlPanel(guildId);
    assert.equal(removeAllCalls, 1, 'Should sweep leftover reactions when setting is enabled');
  } finally {
    cleanup();
  }
});

test('Player panel join button handles missing voice, joinable check, successful join, and stale clicks', async () => {
  const harness = createTestHarness();
  const { db, players, bot, cleanup } = harness;

  try {
    const guildId = 'g-join-btn';
    const player = players.getOrCreate(guildId);
    const joinCalls: Array<{ channelId: string; channelName: string; humanCount: number }> = [];
    let connectedChannelId: string | null = null;
    let connectedChannelName: string | null = null;

    (player as any).getVoiceChannelId = () => connectedChannelId;
    const origGetSnapshot = player.getSnapshot.bind(player);
    (player as any).getSnapshot = () => ({
      ...origGetSnapshot(),
      voiceChannelId: connectedChannelId,
      voiceChannelName: connectedChannelName,
    });
    (player as any).join = async (target: {
      channelId: string;
      channelName: string;
      humanCount: number;
    }) => {
      joinCalls.push({
        channelId: target.channelId,
        channelName: target.channelName,
        humanCount: target.humanCount,
      });
      connectedChannelId = target.channelId;
      connectedChannelName = target.channelName;
    };

    const extractPayloadText = (payload: any): string => {
      const json = payload.components[0].toJSON();
      return (json.components ?? [])
        .map((c: any) => c.content ?? '')
        .join('\n');
    };

    const makeJoinInteraction = (voiceChannel: any) => {
      const replies: any[] = [];
      const edits: any[] = [];
      const deferArgs: any[] = [];
      const interaction: any = {
        deferred: false,
        replied: false,
        customId: 'player:join',
        guildId,
        channelId: 'ch-ctrl',
        user: { id: 'user-1', username: 'alice' },
        member: {
          displayName: 'Alice',
          guild: { id: guildId, voiceAdapterCreator: {} },
          voice: { channel: voiceChannel },
          permissions: { has: () => false },
          roles: { cache: new Map() },
        },
        isChatInputCommand: () => false,
        isButton: () => true,
        isStringSelectMenu: () => false,
        isModalSubmit: () => false,
        isRepliable: () => true,
        deferReply: async (opts?: any) => {
          interaction.deferred = true;
          deferArgs.push(opts);
        },
        reply: async (payload: any) => {
          interaction.replied = true;
          replies.push(payload);
          return payload;
        },
        editReply: async (payload: any) => {
          edits.push(payload);
          return { delete: async () => undefined };
        },
      };
      return { interaction, replies, edits, deferArgs };
    };

    // 1. User not in any voice channel -> ephemeral warning, does not join
    const noVoice = makeJoinInteraction(null);
    await (bot as any).handleInteraction(noVoice.interaction);
    assert.equal(joinCalls.length, 0);
    assert.equal(noVoice.replies.length, 1);
    assert.ok(noVoice.replies[0].flags.includes(MessageFlags.Ephemeral));
    assert.ok(extractPayloadText(noVoice.replies[0]).includes('請先加入一個語音頻道'));

    // 2. Voice channel not joinable -> ephemeral warning, does not join
    const unjoinable = makeJoinInteraction({
      id: 'vc-locked',
      name: 'Locked Room',
      joinable: false,
      members: new Map([['user-1', { user: { bot: false } }]]),
    });
    await (bot as any).handleInteraction(unjoinable.interaction);
    assert.equal(joinCalls.length, 0);
    assert.equal(unjoinable.replies.length, 1);
    assert.ok(extractPayloadText(unjoinable.replies[0]).includes('沒有權限加入語音頻道'));

    // 3. User in joinable voice channel -> defers ephemerally, joins, logs, replies feedback
    const joinable = makeJoinInteraction({
      id: 'vc-1',
      name: 'Music Room',
      joinable: true,
      members: new Map([
        ['user-1', { user: { bot: false } }],
        ['bot-1', { user: { bot: true } }],
      ]),
    });
    await (bot as any).handleInteraction(joinable.interaction);
    assert.equal(joinable.deferArgs.length, 1);
    assert.equal(joinable.deferArgs[0]?.flags, MessageFlags.Ephemeral);
    assert.deepEqual(joinCalls, [{ channelId: 'vc-1', channelName: 'Music Room', humanCount: 1 }]);
    assert.equal(joinable.edits.length, 1);
    assert.ok(extractPayloadText(joinable.edits[0]).includes('已加入語音頻道：**Music Room**'));

    const logs = db.listActionLogs(guildId, 10);
    assert.ok(logs.some((l) => l.action === '加入語音頻道' && l.details.includes('Music Room')));

    // 4. Stale button click after bot is already in a voice channel -> info notice, does not rejoin
    const stale = makeJoinInteraction({
      id: 'vc-2',
      name: 'Other Room',
      joinable: true,
      members: new Map([['user-1', { user: { bot: false } }]]),
    });
    await (bot as any).handleInteraction(stale.interaction);
    assert.equal(joinCalls.length, 1, 'Should not call player.join again when already connected');
    assert.equal(stale.replies.length, 1);
    assert.ok(stale.replies[0].flags.includes(MessageFlags.Ephemeral));
    assert.ok(extractPayloadText(stale.replies[0]).includes('機器人已在語音頻道：**Music Room**'));
  } finally {
    cleanup();
  }
});
