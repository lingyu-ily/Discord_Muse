import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { GatewayIntentBits, MessageFlags, Partials, PermissionFlagsBits } from 'discord.js';
import { BinaryManager } from '../src/audio/binaryManager.js';
import { CacheManager } from '../src/audio/cacheManager.js';
import { PlayerManager } from '../src/audio/playerManager.js';
import { YtDlpService } from '../src/audio/ytdlp.js';
import { loadConfig } from '../src/config.js';
import { AppDatabase } from '../src/db/repositories.js';
import { DiscordBot } from '../src/discord/bot.js';
import { handlePlaylistPickerInteraction, PlaylistPickerStore } from '../src/discord/interactions/playlistPicker.js';
import { ControlPanelManager } from '../src/discord/panelManager.js';
import { PresenceManager } from '../src/discord/presenceManager.js';
import { V2_COLORS, type V2MessagePayload } from '../src/discord/v2Components.js';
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
      assert.equal(migrated.ephemeralAutoDeleteEnabled, false);
      assert.equal(migrated.ephemeralDeleteSec, 10);
      assert.equal(migrated.controlPanelRemoveReactions, true);
      assert.equal(migrated.requireSameVoiceChannel, false);
      assert.equal(migrated.webAccessRoleId, null);
      assert.equal(migrated.webAccessTtlMin, 30);
      assert.equal(db.getGlobalSettings().webPublicUrl, '');

      const disabled = db.updateGuildSettings('g-legacy', {
        controlPanelRemoveReactions: false,
        requireSameVoiceChannel: true,
      });
      assert.equal(disabled.controlPanelRemoveReactions, false);
      assert.equal(disabled.requireSameVoiceChannel, true);

      const reenabled = db.updateGuildSettings('g-legacy', {
        controlPanelRemoveReactions: true,
        requireSameVoiceChannel: false,
      });
      assert.equal(reenabled.controlPanelRemoveReactions, true);
      assert.equal(reenabled.requireSameVoiceChannel, false);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Notice countdowns and deletions follow delivery time and actual reply visibility', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_500 });
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const service = new ActionLogService(db);
  const guildId = 'notice-guild';
  const deleted: string[] = [];
  const edits: Array<{ target: string; content: string[]; color?: number }> = [];
  const webhook = {
    editMessage: async (target: string, payload: V2MessagePayload) => {
      const container = payload.components[0].toJSON();
      const content = container.components.map((component) => 'content' in component ? component.content : '');
      edits.push({ target, content, color: container.accent_color ?? undefined });
      if (content[0] === 'edited') throw new Error('Footer edit failed');
    },
    deleteMessage: async (target: string) => {
      deleted.push(target);
      throw new Error('Message already dismissed');
    },
  };
  const message = (ephemeral: boolean) => ({
    id: 'followup-id',
    flags: { has: (flag: MessageFlags) => ephemeral && flag === MessageFlags.Ephemeral },
  });
  const first: any = { guildId, webhook, ephemeral: true, reply: async () => {} };
  await service.replyNotice(first, 'disabled');
  db.updateGuildSettings(guildId, {
    ephemeralAutoDeleteEnabled: true, ephemeralDeleteSec: 3, actionReplyDeleteSec: 8,
  });
  await assert.rejects(service.replyNotice({ ...first, reply: async () => { throw Error('send failed'); } }, 'failed'));
  await service.replyNotice(first, 'first', 'warning');
  const deferred = { ...first, deferred: true, editReply: async () => message(true) };
  // Defer locked the visibility to private even though the guild requests public feedback.
  await service.replyNotice(deferred, 'edited', undefined, 'channel_autodelete');
  await service.replyNotice({ ...deferred, editReply: async () => message(false) }, 'public edit');
  await service.replyNotice({ ...first, ephemeral: false }, 'public persistent', undefined, 'channel');
  await service.replyNotice({ ...first, ephemeral: false }, 'public auto-delete', undefined, 'channel_autodelete');

  let deliver!: () => void;
  const delivery = new Promise<void>((resolve) => { deliver = resolve; });
  const followUp = async () => { await delivery; return message(true); };
  const pending = service.replyNotice({ ...deferred, replied: true, followUp }, 'followup');
  t.mock.timers.tick(2999);
  assert.deepEqual(deleted, []);
  assert.deepEqual(edits, [
    { target: '@original', content: ['first', '-# 自動刪除：<t:1800000003:R>'], color: V2_COLORS.warning },
    { target: '@original', content: ['edited', '-# 自動刪除：<t:1800000003:R>'], color: V2_COLORS.primary },
    { target: '@original', content: ['public auto-delete', '-# 自動刪除：<t:1800000008:R>'], color: V2_COLORS.primary },
  ]);
  t.mock.timers.tick(1);
  assert.deepEqual(deleted, ['@original', '@original']);
  deliver();
  await pending;
  assert.deepEqual(edits.at(-1), {
    target: 'followup-id', content: ['followup', '-# 自動刪除：<t:1800000006:R>'], color: V2_COLORS.primary,
  });
  db.updateGuildSettings(guildId, { ephemeralAutoDeleteEnabled: false });
  t.mock.timers.tick(2999);
  assert.equal(deleted.length, 2);
  t.mock.timers.tick(1);
  assert.deepEqual(deleted.slice(2), ['followup-id']);
  t.mock.timers.tick(2000);
  assert.deepEqual(deleted.slice(2), ['followup-id', '@original']);
  assert.equal(edits.length, 4);

  const publicDeferred = { ...deferred, editReply: async () => message(false) };
  const publicFollowUp = { ...deferred, replied: true, followUp: async () => message(false) };
  await service.replyNotice(publicDeferred, 'public deferred', undefined, 'channel_autodelete');
  await service.replyNotice(publicFollowUp, 'public followup', undefined, 'channel_autodelete');
  assert.deepEqual(edits.slice(4), [
    { target: '@original', content: ['public deferred', '-# 自動刪除：<t:1800000016:R>'], color: V2_COLORS.primary },
    { target: 'followup-id', content: ['public followup', '-# 自動刪除：<t:1800000016:R>'], color: V2_COLORS.primary },
  ]);
  t.mock.timers.tick(7999);
  assert.equal(deleted.length, 4);
  t.mock.timers.tick(1);
  assert.deepEqual(deleted.slice(4), ['@original', 'followup-id']);
});

test('Slash settings and picker navigation keep views open until a private result is delivered', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { db, bot, cleanup } = createTestHarness();
  t.after(cleanup);
  const guildId = 'g-menu';
  const deleted: string[] = [];
  const edits: Array<{ target: string; payload: string }> = [];
  const webhookFor = (name: string) => ({
    editMessage: async (id: string, payload: V2MessagePayload) => {
      edits.push({ target: `${name}/${id}`, payload: JSON.stringify(payload.components) });
    },
    deleteMessage: async (id: string) => { deleted.push(`${name}/${id}`); },
  });
  const replies: string[] = [];
  const settingsCommand = (sub: string) => ({
    commandName: 'settings', guildId, member: {}, user: { id: 'alice', username: 'Alice' },
    isChatInputCommand: () => true, ephemeral: true, webhook: webhookFor(sub),
    options: {
      getSubcommand: () => sub, getChannel: () => null, getString: () => null,
      getInteger: (key: string) => key === 'ephemeral_delete_sec' ? 2 : null,
      getBoolean: (key: string) => key === 'ephemeral_auto_delete' ? true : null,
    },
    reply: async (payload: any) => { replies.push(JSON.stringify(payload.components)); },
  });
  await (bot as any).handleInteraction(settingsCommand('channels'));
  assert.equal(db.getGuildSettings(guildId).ephemeralDeleteSec, 2);
  await (bot as any).handleInteraction(settingsCommand('view'));
  assert.ok(replies.at(-1)?.includes('私人通知自動刪除：開啟（2 秒）'));
  assert.ok(replies.every((reply) => !reply.includes('-# 自動刪除：')));

  const store = new PlaylistPickerStore();
  const session = store.create({
    guildId, userId: 'alice', userName: 'Alice', playlist: makeFakePlaylist(), voiceChannelId: 'vc',
    target: 'queue',
  });
  const service = new ActionLogService(db);
  const button = (action: string) => ({
    guildId, user: { id: 'alice' }, customId: `plpick:${action}:${session.id}:0`,
    isButton: () => true, webhook: webhookFor(action),
    update: async (payload: V2MessagePayload) => {
      assert.doesNotMatch(JSON.stringify(payload.components), /-# 自動刪除：/);
    },
    message: { flags: { has: (flag: MessageFlags) => flag === MessageFlags.Ephemeral } },
  });
  await handlePlaylistPickerInteraction(button('page') as any, store, service, async () => {});
  t.mock.timers.tick(2000);
  assert.deepEqual(deleted, ['channels/@original']);
  assert.deepEqual(edits.map((edit) => edit.target), ['channels/@original']);
  await handlePlaylistPickerInteraction(button('cancel') as any, store, service, async () => {});
  t.mock.timers.tick(1999);
  assert.equal(deleted.length, 1);
  t.mock.timers.tick(1);
  assert.deepEqual(deleted, ['channels/@original', 'cancel/@original']);
  assert.deepEqual(edits.map((edit) => edit.target), ['channels/@original', 'cancel/@original']);
  for (const edit of edits) assert.match(edit.payload, /-# 自動刪除：<t:\d+:R>/);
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

test('Control panel reaction removal respects guild setting, partials, and panel refresh sweep', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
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

    const refresh = t.mock.method(panelManager, 'refreshControlPanel', async () => {});
    panelManager.scheduleRefresh(guildId);
    await bot.stop();
    t.mock.timers.tick(500);
    assert.equal(refresh.mock.callCount(), 0, 'Shutdown must cancel pending panel refreshes');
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
    const channels = new Map<string, any>();

    (player as any).getVoiceChannelId = () => connectedChannelId;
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
    };

    const extractPayloadText = (payload: any): string => {
      const json = payload.components[0].toJSON();
      return (json.components ?? [])
        .map((c: any) => c.content ?? '')
        .join('\n');
    };

    const makeJoinInteraction = (voiceChannel: any, onDefer?: () => void) => {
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
          guild: { id: guildId, voiceAdapterCreator: {}, channels: { cache: channels } },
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
          onDefer?.();
        },
        reply: async (payload: any) => {
          interaction.replied = true;
          replies.push(payload);
          return payload;
        },
        editReply: async (payload: any) => {
          edits.push(payload);
          return { flags: { has: (flag: MessageFlags) => deferArgs.at(-1)?.flags === flag } };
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
    const musicRoom = {
      id: 'vc-1',
      name: 'Music Room',
      joinable: true,
      isVoiceBased: () => true,
      members: new Map([
        ['user-1', { user: { bot: false } }],
        ['bot-1', { user: { bot: true } }],
      ]),
    };
    channels.set(musicRoom.id, musicRoom);
    const joinable = makeJoinInteraction(musicRoom);
    await (bot as any).handleInteraction(joinable.interaction);
    assert.equal(joinable.deferArgs.length, 1);
    assert.equal(joinable.deferArgs[0]?.flags, MessageFlags.Ephemeral);
    assert.deepEqual(joinCalls, [{ channelId: 'vc-1', channelName: 'Music Room', humanCount: 1 }]);
    assert.equal(joinable.edits.length, 1);
    assert.ok(extractPayloadText(joinable.edits[0]).includes('已加入語音頻道：**Music Room**'));

    const logs = db.listActionLogs(guildId, 10);
    assert.ok(logs.some((l) => l.action === '加入語音頻道' && l.details.includes('Music Room')));

    // 4. Stale click while a listener is still there.
    const otherRoom = {
      id: 'vc-2',
      name: 'Other Room',
      joinable: true,
      members: new Map([['user-1', { user: { bot: false } }]]),
    };
    const stale = makeJoinInteraction(otherRoom);
    await (bot as any).handleInteraction(stale.interaction);
    assert.equal(joinCalls.length, 1, 'Should not call player.join again when already connected');
    assert.equal(stale.replies.length, 1);
    assert.ok(stale.replies[0].flags.includes(MessageFlags.Ephemeral));
    assert.ok(extractPayloadText(stale.replies[0]).includes('機器人已在語音頻道：**Music Room**'));

    // 5. The last human leaves. A return during defer prevents moving the bot.
    musicRoom.members.delete('user-1');
    const returned = makeJoinInteraction(otherRoom, () => {
      musicRoom.members.set('user-2', { user: { bot: false } });
    });
    await (bot as any).handleInteraction(returned.interaction);
    assert.equal(joinCalls.length, 1);
    assert.ok(extractPayloadText(returned.edits[0]).includes('機器人已在語音頻道：**Music Room**'));

    // 6. Only bots remain. The caller must still be in a joinable voice channel.
    musicRoom.members.delete('user-2');
    const missing = makeJoinInteraction(null);
    const locked = makeJoinInteraction({ ...otherRoom, joinable: false });
    await (bot as any).handleInteraction(missing.interaction);
    await (bot as any).handleInteraction(locked.interaction);
    assert.ok(extractPayloadText(missing.replies[0]).includes('請先加入一個語音頻道'));
    assert.ok(extractPayloadText(locked.replies[0]).includes('沒有權限加入語音頻道'));
    assert.equal(joinCalls.length, 1);

    const move = makeJoinInteraction(otherRoom);
    await (bot as any).handleInteraction(move.interaction);
    assert.equal(joinCalls.length, 2);
    assert.deepEqual(joinCalls[1], { channelId: 'vc-2', channelName: 'Other Room', humanCount: 1 });
    assert.ok(extractPayloadText(move.edits[0]).includes('已加入語音頻道：**Other Room**'));
  } finally {
    cleanup();
  }
});

test('Per-guild requireSameVoiceChannel enforces same voice channel across buttons, commands, queue manager, direct requests, and pickers', async () => {
  const harness = createTestHarness();
  const { db, ytdlp, players, bot, cleanup } = harness;

  try {
    const guildId = 'g-same-vc';
    const controlChannelId = 'ch-ctrl';
    db.updateGuildSettings(guildId, {
      controlChannelId,
      controlChannelDirectRequest: true,
    });

    const player = players.getOrCreate(guildId);
    let connectedChannelId: string | null = 'vc-1';
    let skipCalls = 0;
    let pauseCalls = 0;
    let clearCalls = 0;
    let removeCalls = 0;
    let enqueueCalls = 0;
    let startDefaultCalls = 0;

    (player as any).getVoiceChannelId = () => connectedChannelId;
    (player as any).skip = async () => {
      skipCalls++;
      return makeFakeTrack('Skipped Track');
    };
    (player as any).pause = () => {
      pauseCalls++;
      return true;
    };
    (player as any).clearQueue = () => {
      clearCalls++;
      return 2;
    };
    (player as any).removeTracksByIds = () => {
      removeCalls++;
      return [makeFakeTrack('Removed Track')];
    };
    (player as any).enqueue = (tracks: Track[]) => {
      enqueueCalls += tracks.length;
      return { added: tracks, rejectedCount: 0 };
    };
    (player as any).startDefaultPlaylist = () => {
      startDefaultCalls++;
      return 'started';
    };
    ytdlp.resolveSingleTrack = async () => makeFakeTrack('Requested Song');
    ytdlp.inspectPlaylist = async () => makeFakePlaylist();

    const extractPayloadText = (payload: any): string => {
      const json = payload.components[0].toJSON();
      return (json.components ?? [])
        .map((c: any) => c.content ?? '')
        .join('\n');
    };

    const makeMember = (voiceChannelId: string | null) => ({
      displayName: 'Alice',
      guild: { id: guildId, voiceAdapterCreator: {} },
      voice: {
        channel: voiceChannelId
          ? {
              id: voiceChannelId,
              name: voiceChannelId === 'vc-1' ? 'Music Room' : 'Other Room',
              members: new Map([['user-1', { user: { bot: false } }]]),
            }
          : null,
      },
      permissions: { has: () => true },
      roles: { cache: new Map() },
    });

    const makeButton = (customId: string, voiceChannelId: string | null) => {
      const replies: any[] = [];
      const updates: any[] = [];
      let modalShown = false;
      const interaction: any = {
        deferred: false,
        replied: false,
        customId,
        guildId,
        channelId: controlChannelId,
        user: { id: 'user-1', username: 'alice', displayName: 'Alice' },
        member: makeMember(voiceChannelId),
        isChatInputCommand: () => false,
        isButton: () => true,
        isStringSelectMenu: () => false,
        isModalSubmit: () => false,
        isRepliable: () => true,
        showModal: async () => {
          modalShown = true;
        },
        reply: async (payload: any) => {
          interaction.replied = true;
          replies.push(payload);
          return payload;
        },
        update: async (payload: any) => {
          updates.push(payload);
          return payload;
        },
      };
      return { interaction, replies, updates, isModalShown: () => modalShown };
    };

    const makeSelect = (customId: string, values: string[], voiceChannelId: string | null) => {
      const replies: any[] = [];
      const updates: any[] = [];
      const interaction: any = {
        deferred: false,
        replied: false,
        customId,
        values,
        guildId,
        channelId: controlChannelId,
        user: { id: 'user-1', username: 'alice', displayName: 'Alice' },
        member: makeMember(voiceChannelId),
        isChatInputCommand: () => false,
        isButton: () => false,
        isStringSelectMenu: () => true,
        isModalSubmit: () => false,
        isRepliable: () => true,
        reply: async (payload: any) => {
          interaction.replied = true;
          replies.push(payload);
          return payload;
        },
        update: async (payload: any) => {
          updates.push(payload);
          return payload;
        },
      };
      return { interaction, replies, updates };
    };

    const makeSlash = (
      commandName: string,
      voiceChannelId: string | null,
      opts: {
        subcommand?: string;
        strings?: Record<string, string | null>;
        booleans?: Record<string, boolean | null>;
        integers?: Record<string, number | null>;
        numbers?: Record<string, number | null>;
      } = {},
    ) => {
      const replies: any[] = [];
      const edits: any[] = [];
      const interaction: any = {
        deferred: false,
        replied: false,
        commandName,
        guildId,
        channelId: controlChannelId,
        user: { id: 'user-1', username: 'alice' },
        member: makeMember(voiceChannelId),
        options: {
          getSubcommand: () => opts.subcommand ?? '',
          getString: (k: string) => opts.strings?.[k] ?? null,
          getBoolean: (k: string) => opts.booleans?.[k] ?? null,
          getInteger: (k: string) => opts.integers?.[k] ?? null,
          getNumber: (k: string) => opts.numbers?.[k] ?? null,
          getRole: () => null,
        },
        isChatInputCommand: () => true,
        isButton: () => false,
        isStringSelectMenu: () => false,
        isModalSubmit: () => false,
        isRepliable: () => true,
        deferReply: async (options?: { flags?: MessageFlags }) => {
          interaction.deferred = true;
          interaction.ephemeral = options?.flags === MessageFlags.Ephemeral;
        },
        reply: async (payload: any) => {
          interaction.replied = true;
          replies.push(payload);
          return payload;
        },
        editReply: async (payload: any) => {
          edits.push(payload);
          return { flags: { has: (flag: MessageFlags) => interaction.ephemeral && flag === MessageFlags.Ephemeral } };
        },
      };
      return { interaction, replies, edits };
    };

    // 1. Setting disabled by default: remote user can skip, clear queue, and request tracks
    assert.equal(db.getGuildSettings(guildId).requireSameVoiceChannel, false);
    const skipOff = makeButton('player:skip', null);
    await (bot as any).handleInteraction(skipOff.interaction);
    assert.equal(skipCalls, 1);

    const clearOff = makeButton('qmgr:clear:0', 'vc-2');
    await (bot as any).handleInteraction(clearOff.interaction);
    assert.equal(clearCalls, 1);

    // 2. Enable via /settings playback require_same_voice_channel:true
    const enableCmd = makeSlash('settings', null, {
      subcommand: 'playback',
      booleans: { require_same_voice_channel: true },
    });
    await (bot as any).handleInteraction(enableCmd.interaction);
    assert.equal(db.getGuildSettings(guildId).requireSameVoiceChannel, true);

    // 3. Enabled & bot in vc-1: users outside vc-1 are blocked across all mutating paths
    const skipNoVc = makeButton('player:skip', null);
    await (bot as any).handleInteraction(skipNoVc.interaction);
    assert.equal(skipCalls, 1);
    assert.ok(extractPayloadText(skipNoVc.replies[0]).includes('<#vc-1>'));

    const modalOtherVc = makeButton('player:add_modal', 'vc-2');
    await (bot as any).handleInteraction(modalOtherVc.interaction);
    assert.equal(modalOtherVc.isModalShown(), false);
    assert.ok(extractPayloadText(modalOtherVc.replies[0]).includes('<#vc-1>'));

    const pauseOtherVc = makeSlash('pause', 'vc-2');
    await (bot as any).handleInteraction(pauseOtherVc.interaction);
    assert.equal(pauseCalls, 0);
    assert.ok(extractPayloadText(pauseOtherVc.replies[0]).includes('<#vc-1>'));

    const playOtherVc = makeSlash('play', 'vc-2', {
      strings: { query: 'https://www.youtube.com/watch?v=abc123' },
    });
    await (bot as any).handleInteraction(playOtherVc.interaction);
    assert.equal(enqueueCalls, 0);
    assert.ok(extractPayloadText(playOtherVc.edits[0]).includes('<#vc-1>'));

    const defaultPlayOtherVc = makeSlash('default-playlist', 'vc-2', { subcommand: 'play' });
    await (bot as any).handleInteraction(defaultPlayOtherVc.interaction);
    assert.equal(startDefaultCalls, 0);
    assert.ok(extractPayloadText(defaultPlayOtherVc.replies[0]).includes('<#vc-1>'));

    const originalPlaylistId = db.activeDefaultPlaylistId(guildId);
    const nextPlaylist = db.createDefaultPlaylist(guildId, '測試歌單');
    const otherVcSelection = makeSelect('qmgr:playlist:0', [nextPlaylist.id], 'vc-2');
    await (bot as any).handleInteraction(otherVcSelection.interaction);
    assert.ok(extractPayloadText(otherVcSelection.replies[0]).includes('<#vc-1>'));
    db.updateGuildSettings(guildId, { djRoleId: 'dj' });
    const nonDj = makeSelect('qmgr:playlist:0', [nextPlaylist.id], 'vc-1');
    nonDj.interaction.member.permissions.has = () => false;
    await (bot as any).handleInteraction(nonDj.interaction);
    assert.ok(extractPayloadText(nonDj.replies[0]).includes('DJ'));
    assert.equal(db.activeDefaultPlaylistId(guildId), originalPlaylistId);
    db.updateGuildSettings(guildId, { djRoleId: null });
    const sameVcSelection = makeSelect('qmgr:playlist:0', [nextPlaylist.id], 'vc-1');
    await (bot as any).handleInteraction(sameVcSelection.interaction);
    assert.ok(extractPayloadText(sameVcSelection.updates[0]).includes('測試歌單'));
    assert.equal(player.getSnapshot().activeDefaultPlaylistId, nextPlaylist.id);
    const stale = makeSelect('qmgr:playlist:0', ['missing'], 'vc-1');
    await (bot as any).handleInteraction(stale.interaction);
    assert.ok(extractPayloadText(stale.updates[0]).includes('找不到'));
    assert.equal(db.activeDefaultPlaylistId(guildId), nextPlaylist.id);

    // A switch during Discord playlist import must not redirect the pending selection.
    const pendingImport = makeSlash('default-playlist', 'vc-1', {
      subcommand: 'add', strings: { query: makeFakePlaylist().url },
    });
    await (bot as any).handleInteraction(pendingImport.interaction);
    const picker = pendingImport.edits[0].components[0].toJSON();
    const allButton = picker.components.flatMap((c: any) => c.components ?? [])
      .find((item: any) => item.custom_id?.startsWith('plpick:all:'));
    assert.ok(allButton);
    player.selectDefaultPlaylist(originalPlaylistId);
    const confirmImport = makeButton(allButton.custom_id, 'vc-1');
    confirmImport.interaction.message = { flags: { has: (flag: MessageFlags) => flag === MessageFlags.Ephemeral } };
    await (bot as any).handleInteraction(confirmImport.interaction);
    assert.equal(confirmImport.replies.length, 0);
    assert.ok(extractPayloadText(confirmImport.updates[0]).includes('測試歌單'));
    assert.equal(db.countDefaultPlaylistTracks(guildId), 0);
    assert.equal(db.countDefaultPlaylistTracks(guildId, nextPlaylist.id), 2);

    const qmgrRemoveOtherVc = makeSelect('qmgr:remove:0', ['track-1'], 'vc-2');
    await (bot as any).handleInteraction(qmgrRemoveOtherVc.interaction);
    assert.equal(removeCalls, 0);
    assert.equal(qmgrRemoveOtherVc.updates.length, 0);
    assert.ok(extractPayloadText(qmgrRemoveOtherVc.replies[0]).includes('<#vc-1>'));

    const qmgrClearOtherVc = makeButton('qmgr:clear:0', 'vc-2');
    await (bot as any).handleInteraction(qmgrClearOtherVc.interaction);
    assert.equal(clearCalls, 1);
    assert.ok(extractPayloadText(qmgrClearOtherVc.replies[0]).includes('<#vc-1>'));

    const directOtherVc = makeFakeControlMessage({
      guildId,
      channelId: controlChannelId,
      content: 'https://www.youtube.com/watch?v=abc123',
      inVoice: true,
    });
    directOtherVc.message.member.voice.channel.id = 'vc-2';
    await bot.handleControlChannelMessage(directOtherVc.message);
    assert.equal(enqueueCalls, 0);
    assert.ok(extractPayloadText(directOtherVc.sentMessages[0].payload).includes('<#vc-1>'));

    // 4. Read-only views remain allowed even outside vc-1
    const openQmgr = makeButton('player:manage_queue', 'vc-2');
    await (bot as any).handleInteraction(openQmgr.interaction);
    assert.equal(openQmgr.replies.length, 1);
    assert.ok(extractPayloadText(openQmgr.replies[0]).includes('佇列管理'));

    const refreshQmgr = makeButton('qmgr:refresh:0', 'vc-2');
    await (bot as any).handleInteraction(refreshQmgr.interaction);
    assert.equal(refreshQmgr.updates.length, 1);

    const nowPlaying = makeSlash('nowplaying', null);
    await (bot as any).handleInteraction(nowPlaying.interaction);
    assert.equal(nowPlaying.replies.length, 1);

    // 5. Same voice channel (vc-1) is allowed on all mutating paths
    const skipSameVc = makeButton('player:skip', 'vc-1');
    await (bot as any).handleInteraction(skipSameVc.interaction);
    assert.equal(skipCalls, 2);

    const modalSameVc = makeButton('player:add_modal', 'vc-1');
    await (bot as any).handleInteraction(modalSameVc.interaction);
    assert.equal(modalSameVc.isModalShown(), true);

    const pauseSameVc = makeSlash('pause', 'vc-1');
    await (bot as any).handleInteraction(pauseSameVc.interaction);
    assert.equal(pauseCalls, 1);

    const defaultPlaySameVc = makeSlash('default-playlist', 'vc-1', { subcommand: 'play' });
    await (bot as any).handleInteraction(defaultPlaySameVc.interaction);
    assert.equal(startDefaultCalls, 1);

    const qmgrClearSameVc = makeButton('qmgr:clear:0', 'vc-1');
    await (bot as any).handleInteraction(qmgrClearSameVc.interaction);
    assert.equal(clearCalls, 2);

    const directSameVc = makeFakeControlMessage({
      guildId,
      channelId: controlChannelId,
      content: 'https://www.youtube.com/watch?v=abc123',
      inVoice: true,
    });
    await bot.handleControlChannelMessage(directSameVc.message);
    assert.equal(enqueueCalls, 1);

    // 6. Picker race condition: open in vc-1, leave before confirm -> blocked & session preserved -> rejoin vc-1 -> succeeds
    const pickerMsg = makeFakeControlMessage({
      guildId,
      channelId: controlChannelId,
      content: 'https://www.youtube.com/watch?v=abc123&list=PL123',
      inVoice: true,
    });
    await bot.handleControlChannelMessage(pickerMsg.message);
    const json = pickerMsg.sentMessages[0].payload.components[0].toJSON();
    let confirmId = '';
    for (const child of json.components ?? []) {
      for (const sub of child.components ?? []) {
        if (typeof sub.custom_id === 'string' && sub.custom_id.startsWith('plpick:current:')) {
          confirmId = sub.custom_id;
        }
      }
    }
    assert.ok(confirmId, 'Expected playlist picker confirm button');

    const confirmLeft = makeButton(confirmId, 'vc-2');
    confirmLeft.interaction.message = pickerMsg.sentMessages[0];
    await (bot as any).handleInteraction(confirmLeft.interaction);
    assert.equal(enqueueCalls, 1, 'Should block picker confirm after leaving vc-1');
    assert.ok(extractPayloadText(confirmLeft.replies[0]).includes('<#vc-1>'));

    const confirmRejoined = makeButton(confirmId, 'vc-1');
    confirmRejoined.interaction.message = pickerMsg.sentMessages[0];
    await (bot as any).handleInteraction(confirmRejoined.interaction);
    assert.equal(enqueueCalls, 2, 'Session should remain valid and succeed after rejoining vc-1');
    assert.equal(confirmRejoined.updates.length, 1);

    // 7. Bot disconnected: playback prep buttons are not false-blocked, while /play still requires voice
    connectedChannelId = null;
    const volNoVc = makeButton('player:vol_up', null);
    await (bot as any).handleInteraction(volNoVc.interaction);
    assert.ok(extractPayloadText(volNoVc.replies[0]).includes('音量已調整'));

    const playDisconnectedNoVc = makeSlash('play', null, {
      strings: { query: 'https://www.youtube.com/watch?v=abc123' },
    });
    await (bot as any).handleInteraction(playDisconnectedNoVc.interaction);
    assert.ok(extractPayloadText(playDisconnectedNoVc.edits[0]).includes('請先加入一個語音頻道'));
  } finally {
    cleanup();
  }
});

test('Discord quick settings panel toggles follow playback access and gate time-limited web links by role', async () => {
  const harness = createTestHarness();
  const { db, players, bot, cleanup } = harness;

  try {
    const guildId = 'g-quick-settings';
    const player = players.getOrCreate(guildId);
    let connectedChannelId: string | null = 'vc-1';
    const onSettingsChangedCalls: boolean[] = [];
    (player as any).getVoiceChannelId = () => connectedChannelId;
    (player as any).onSettingsChanged = (normChanged: boolean) => {
      onSettingsChangedCalls.push(normChanged);
    };

    const extractPayloadText = (payload: any): string => {
      const json = payload.components[0].toJSON();
      return (json.components ?? []).map((c: any) => c.content ?? '').join('\n');
    };

    const collectButtons = (payload: any): Array<{ custom_id?: string; url?: string; style?: number }> => {
      const json = payload.components[0].toJSON();
      const buttons: Array<{ custom_id?: string; url?: string; style?: number }> = [];
      for (const child of json.components ?? []) {
        for (const sub of child.components ?? []) {
          if (sub.type === 2) buttons.push(sub);
        }
      }
      return buttons;
    };

    const makeButton = (
      customId: string,
      opts: { roles?: string[]; isAdmin?: boolean; voiceChannelId?: string | null } = {},
    ) => {
      const replies: any[] = [];
      const updates: any[] = [];
      const roleSet = new Set(opts.roles ?? []);
      const interaction: any = {
        customId,
        guildId,
        channelId: 'ch-ctrl',
        user: { id: 'user-42', username: 'bob' },
        member: {
          displayName: 'Bob',
          guild: { id: guildId },
          voice: { channel: opts.voiceChannelId ? { id: opts.voiceChannelId } : null },
          permissions: {
            has: (perm: bigint) =>
              Boolean(opts.isAdmin) &&
              (perm === PermissionFlagsBits.ManageGuild || perm === PermissionFlagsBits.Administrator),
          },
          roles: { cache: { has: (roleId: string) => roleSet.has(roleId) } },
        },
        isChatInputCommand: () => false,
        isButton: () => true,
        isStringSelectMenu: () => false,
        isModalSubmit: () => false,
        isRepliable: () => true,
        reply: async (payload: any) => {
          replies.push(payload);
          return payload;
        },
        update: async (payload: any) => {
          updates.push(payload);
          return payload;
        },
      };
      return { interaction, replies, updates };
    };

    db.updateGuildSettings(guildId, {
      djRoleId: 'role-dj',
      webAccessRoleId: 'role-web',
      webAccessTtlMin: 45,
      requireSameVoiceChannel: true,
    });

    // 1. Opening player:settings as normal user hides cfg:web_link
    const openNormal = makeButton('player:settings', { roles: [], voiceChannelId: 'vc-1' });
    await (bot as any).handleInteraction(openNormal.interaction);
    assert.equal(openNormal.replies.length, 1);
    assert.ok(openNormal.replies[0].flags.includes(MessageFlags.Ephemeral));
    assert.equal(
      collectButtons(openNormal.replies[0]).some((b) => b.custom_id === 'cfg:web_link'),
      false,
    );

    // 2. Toggle denied when missing DJ role or not in same voice channel
    const toggleNoDj = makeButton('cfg:toggle:normalizeVolume', { roles: [], voiceChannelId: 'vc-1' });
    await (bot as any).handleInteraction(toggleNoDj.interaction);
    assert.equal(toggleNoDj.updates.length, 0);
    assert.ok(extractPayloadText(toggleNoDj.replies[0]).includes('<@&role-dj>'));

    const toggleWrongVc = makeButton('cfg:toggle:normalizeVolume', { roles: ['role-dj'], voiceChannelId: 'vc-2' });
    await (bot as any).handleInteraction(toggleWrongVc.interaction);
    assert.equal(toggleWrongVc.updates.length, 0);
    assert.ok(extractPayloadText(toggleWrongVc.replies[0]).includes('<#vc-1>'));

    // 3. Toggle succeeds with DJ role in same voice channel across all 6 settings
    const keys = [
      'normalizeVolume',
      'pauseFadeEnabled',
      'trackFadeEnabled',
      'autoResumeOnRejoin',
      'defaultPlaylistEnabled',
      'defaultPlaylistInterruptOnRequest',
    ] as const;
    for (const key of keys) {
      const before = db.getGuildSettings(guildId)[key];
      const toggleOk = makeButton(`cfg:toggle:${key}`, { roles: ['role-dj'], voiceChannelId: 'vc-1' });
      await (bot as any).handleInteraction(toggleOk.interaction);
      assert.equal(toggleOk.updates.length, 1, `Expected update for ${key}`);
      assert.equal(db.getGuildSettings(guildId)[key], !before, `Expected ${key} to flip`);
    }
    assert.equal(onSettingsChangedCalls[0], true, 'normalizeVolume toggle should trigger audio pipeline reload');
    assert.deepEqual(onSettingsChangedCalls.slice(1), [false, false, false, false, false]);

    // 4. Direct click on cfg:web_link denied for non-eligible member
    const webDenied = makeButton('cfg:web_link', { roles: ['role-dj'], voiceChannelId: 'vc-1' });
    await (bot as any).handleInteraction(webDenied.interaction);
    assert.equal(webDenied.updates.length, 0);
    assert.ok(extractPayloadText(webDenied.replies[0]).includes('<@&role-web>'));

    // 5. Member with webAccessRoleId sees cfg:web_link; missing webPublicUrl yields clear warning
    const openWebUser = makeButton('player:settings', { roles: ['role-web'] });
    await (bot as any).handleInteraction(openWebUser.interaction);
    assert.equal(
      collectButtons(openWebUser.replies[0]).some((b) => b.custom_id === 'cfg:web_link'),
      true,
    );

    const webNoUrl = makeButton('cfg:web_link', { roles: ['role-web'] });
    await (bot as any).handleInteraction(webNoUrl.interaction);
    assert.equal(webNoUrl.updates.length, 1);
    assert.ok(extractPayloadText(webNoUrl.updates[0]).includes('WEB_PUBLIC_URL'));

    // 6. Configure webPublicUrl -> generates Link button with signed /api/auth/magic URL
    db.updateGlobalSettings({ webPublicUrl: 'https://muse.example.com/' });
    const webOk = makeButton('cfg:web_link', { roles: ['role-web'] });
    await (bot as any).handleInteraction(webOk.interaction);
    assert.equal(webOk.updates.length, 1);
    const linkBtn = collectButtons(webOk.updates[0]).find((b) => typeof b.url === 'string');
    assert.ok(linkBtn?.url?.startsWith('https://muse.example.com/api/auth/magic?token='));

    // 7. ManageGuild admin can also generate link without holding webAccessRoleId
    const webAdminOk = makeButton('cfg:web_link', { roles: [], isAdmin: true });
    await (bot as any).handleInteraction(webAdminOk.interaction);
    assert.equal(webAdminOk.updates.length, 1);
    assert.ok(
      collectButtons(webAdminOk.updates[0]).some(
        (b) => typeof b.url === 'string' && b.url.startsWith('https://muse.example.com/api/auth/magic?token='),
      ),
    );
  } finally {
    cleanup();
  }
});
