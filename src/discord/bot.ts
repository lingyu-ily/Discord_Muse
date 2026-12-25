import crypto from 'node:crypto';
import {
  ActionRowBuilder,
  ChannelType,
  Client,
  Events,
  escapeMarkdown,
  GatewayIntentBits,
  GuildMember,
  MessageFlags,
  ModalBuilder,
  Partials,
  PermissionFlagsBits,
  RESTEvents,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Message,
  type MessageReaction,
  type ModalSubmitInteraction,
  type PartialMessageReaction,
  type PartialUser,
  type StringSelectMenuInteraction,
  type User,
  type VoiceBasedChannel,
  type VoiceState,
} from 'discord.js';
import type { CacheManager } from '../audio/cacheManager.js';
import type { PlayerManager } from '../audio/playerManager.js';
import type { SpotifyAudioEngine } from '../audio/spotifyAudioEngine.js';
import { validateQueryForMode, type YtDlpService } from '../audio/ytdlp.js';
import type { AppConfig } from '../config.js';
import type { AppDatabase } from '../db/repositories.js';
import type {
  PlatformBotAdapter,
  PlatformGuildSummary,
  PlatformStatusInfo,
} from '../platform/botRegistry.js';
import { isFluxerGuildId } from '../platform/guildKey.js';
import type { ActionLogService } from '../services/actionLogService.js';
import type {
  ActionLogEntry,
  ActionReplyMode,
  DefaultPlaylistMode,
  LoopMode,
  PlaybackSourceMode,
  PlaylistEntry,
  TrackFadeMode,
} from '../types/music.js';
import { formatBytes, formatDuration, parseTimeToSeconds, truncate } from '../utils/format.js';
import { registerSlashCommands } from './deployCommands.js';
import {
  PlaylistPickerStore,
  buildPlaylistPickerPayload,
  handlePlaylistPickerInteraction,
  playlistEntriesToTracks,
  type PlaylistPickerSession,
} from './interactions/playlistPicker.js';
import {
  handleQueueManagerInteraction,
  openEphemeralQueueManager,
} from './interactions/queueManager.js';
import {
  handleSettingsPanelInteraction,
  openEphemeralSettingsPanel,
} from './interactions/settingsPanel.js';
import type { ControlPanelManager } from './panelManager.js';
import { renderPlayerPanel } from './panelRenderer.js';
import type { PresenceManager } from './presenceManager.js';
import { buildV2NoticePayload, toEphemeralV2 } from './v2Components.js';
import {
  buildActionLogPayload,
  buildCacheStatusPayload,
  buildDefaultPlaylistViewPayload,
  buildQueueViewPayload,
  buildSearchPickerPayload,
  buildSettingsViewPayload,
} from './views.js';

export interface DeletableMessage {
  delete(): Promise<unknown>;
}

export function schedulePairedDelete(
  messages: Array<DeletableMessage | null | undefined>,
  delayMs: number,
  onBeforeDelete?: () => void,
): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    onBeforeDelete?.();
    for (const msg of messages) {
      msg?.delete().catch(() => undefined);
    }
  }, delayMs);
  timer.unref?.();
  return timer;
}

interface SearchSession {
  userId: string;
  guildId: string;
  voiceChannelId: string;
  source: 'youtube' | 'spotify';
  entries: PlaylistEntry[];
  createdAt: number;
}

export class DiscordBot {
  public readonly client: Client;
  private readonly playlistStore = new PlaylistPickerStore();
  private readonly searchSessions = new Map<string, SearchSession>();
  private readonly controlPickerCleanups = new Map<
    string,
    { sourceMessage: Message; timeout: ReturnType<typeof setTimeout> }
  >();
  private ready = false;

  constructor(
    private readonly config: AppConfig,
    private readonly db: AppDatabase,
    private readonly players: PlayerManager,
    private readonly cache: CacheManager,
    private readonly ytdlp: YtDlpService,
    private readonly actionLogs: ActionLogService,
    private readonly panelManager: ControlPanelManager,
    private readonly presenceManager: PresenceManager,
    private readonly spotifyEngine: SpotifyAudioEngine | null = null,
  ) {
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.MessageContent,
      ],
      partials: [Partials.Message, Partials.Channel, Partials.Reaction],
    });

    this.attachPlayerSystemLogs();
    this.registerEventHandlers();
  }

  isEnabled(): boolean {
    return Boolean(this.config.discordToken);
  }

  isReady(): boolean {
    return this.ready;
  }

  getStatus(): PlatformStatusInfo {
    const user = this.client.user;
    return {
      platform: 'discord',
      enabled: this.isEnabled(),
      ready: this.ready,
      tag: user?.tag ?? null,
      avatarUrl: user?.displayAvatarURL?.() ?? null,
      guildCount: this.ready ? this.client.guilds.cache.size : 0,
    };
  }

  async sendLogMessage(
    _guildId: string,
    channelId: string,
    entry: ActionLogEntry,
  ): Promise<void> {
    if (!this.ready) return;
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (!channel || !channel.isTextBased() || !('send' in channel)) return;
      const payload = buildActionLogPayload(entry);
      await (channel as { send: (p: unknown) => Promise<unknown> }).send(payload);
    } catch (err) {
      console.warn(`[DiscordBot] 無法傳送紀錄至頻道 ${channelId}:`, (err as Error).message);
    }
  }

  asPlatformAdapter(): PlatformBotAdapter {
    return {
      platform: 'discord',
      isEnabled: () => this.isEnabled(),
      isReady: () => this.isReady(),
      getStatus: () => this.getStatus(),
      start: () => this.start(),
      stop: () => this.stop(),
      listGuildSummaries: () => this.listGuildSummaries(),
      joinVoiceChannelById: (guildId, channelId) => this.joinVoiceChannelById(guildId, channelId),
      deployControlPanel: (guildId, channelId) =>
        this.panelManager.deployControlPanel(guildId, channelId),
      scheduleControlPanelRefresh: (guildId, delayMs) =>
        this.panelManager.scheduleRefresh(guildId, delayMs),
      refreshPresence: () => this.presenceManager.refreshAll(),
      sendLogMessage: (guildId, channelId, entry) =>
        this.sendLogMessage(guildId, channelId, entry),
    };
  }

  async start(): Promise<void> {
    if (!this.config.discordToken) {
      console.warn('[Discord] 未設定 DISCORD_TOKEN，將僅啟動網頁後台模式。');
      return;
    }

    this.actionLogs.attachDiscordClient(this.client);
    this.panelManager.attachClient(this.client);
    this.presenceManager.attachClient(this.client);

    await this.client.login(this.config.discordToken);

    if (this.config.discordClientId) {
      try {
        await registerSlashCommands(
          this.config.discordToken,
          this.config.discordClientId,
          this.config.discordDevGuildId,
        );
      } catch (err) {
        console.warn('[Discord] 自動註冊 Slash 指令失敗:', (err as Error).message);
      }
    }
  }

  async stop(): Promise<void> {
    this.ready = false;
    this.panelManager.detachClient();
    this.presenceManager.detachClient();
    await this.client.destroy();
  }

  private attachPlayerSystemLogs(): void {
    this.players.on('emptyPaused', ({ guildId, emptyLeaveAt }: { guildId: string; emptyLeaveAt: number | null }) => {
      if (isFluxerGuildId(guildId)) return;
      const sec = emptyLeaveAt ? Math.max(1, Math.round((emptyLeaveAt - Date.now()) / 1000)) : 0;
      void this.actionLogs.log({
        guildId,
        actorId: 'system',
        actorName: 'Discord Muse',
        source: 'system',
        action: '頻道無人自動暫停',
        details: sec > 0 ? `語音頻道已無成員，暫停播放並開始倒數 ${sec} 秒後退出。` : '語音頻道已無成員，已暫停播放。',
      });
    });

    this.players.on('emptyResumed', ({ guildId }: { guildId: string }) => {
      if (isFluxerGuildId(guildId)) return;
      void this.actionLogs.log({
        guildId,
        actorId: 'system',
        actorName: 'Discord Muse',
        source: 'system',
        action: '成員回歸自動續播',
        details: '偵測到成員回到語音頻道，已取消退房倒數並恢復播放。',
      });
    });

    this.players.on('emptyLeaveTimeout', ({ guildId }: { guildId: string }) => {
      if (isFluxerGuildId(guildId)) return;
      void this.actionLogs.log({
        guildId,
        actorId: 'system',
        actorName: 'Discord Muse',
        source: 'system',
        action: '無人逾時自動離開',
        details: '語音頻道無人時間已達上限，已自動退出語音頻道（佇列已保留）。',
      });
    });

    this.players.on('trackError', ({ guildId, track, error }: { guildId: string; track: { title: string }; error: string }) => {
      if (isFluxerGuildId(guildId)) return;
      void this.actionLogs.log({
        guildId,
        actorId: 'system',
        actorName: 'Discord Muse',
        source: 'system',
        action: '曲目播放錯誤',
        details: `跳過「${track.title}」：${error}`,
      });
    });

    this.players.on(
      'defaultPlaylistErrorLimit',
      ({ guildId, errorCount }: { guildId: string; errorCount: number }) => {
        if (isFluxerGuildId(guildId)) return;
        void this.actionLogs.log({
          guildId,
          actorId: 'system',
          actorName: 'Discord Muse',
          source: 'system',
          action: '預設播放清單自動暫停',
          details: `連續 ${errorCount} 首預設清單曲目無法播放，已自動停止補播以避免無限重試。`,
        });
      },
    );
  }

  private registerEventHandlers(): void {
    this.client.rest.on(RESTEvents.RateLimited, (info) => {
      const waitMs = Math.max(info.retryAfter ?? 0, info.timeToReset ?? 0);
      if (info.global || waitMs >= 1000) {
        console.warn(
          `[Discord REST] 觸發速率限制: ${info.method} ${info.route} (target=${info.majorParameter}, scope=${info.scope}, wait=${waitMs}ms, global=${info.global})`,
        );
      }
    });

    this.client.once(Events.ClientReady, (c) => {
      this.ready = true;
      console.log(`[Discord] 已登入為 ${c.user.tag}（服務 ${c.guilds.cache.size} 個伺服器）`);
      this.presenceManager.refreshAll();
      for (const guild of c.guilds.cache.values()) {
        const s = this.db.getGuildSettings(guild.id);
        if (s.controlChannelId) {
          this.panelManager.scheduleRefresh(guild.id, 1000);
        }
      }
    });

    this.client.on('voiceStateUpdate', (oldState, newState) => {
      this.handleVoiceStateUpdate(oldState, newState);
    });

    this.client.on('messageCreate', (message) => {
      void this.handleControlChannelMessage(message);
    });

    this.client.on('messageReactionAdd', (reaction, user) => {
      void this.handleControlPanelReaction(reaction, user);
    });

    this.client.on('interactionCreate', (interaction) => {
      void this.handleInteraction(interaction);
    });
  }

  // ==================== Voice State Tracking ====================

  private countHumansInChannel(channel: VoiceBasedChannel): number {
    let count = 0;
    for (const member of channel.members.values()) {
      if (!member.user.bot) count++;
    }
    return count;
  }

  private handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): void {
    const guild = newState.guild || oldState.guild;
    const player = this.players.get(guild.id);
    if (!player) return;

    const botId = this.client.user?.id;
    const botChannelId = player.getVoiceChannelId();

    // Case 1: The bot itself moved or was disconnected
    if (botId && (oldState.id === botId || newState.id === botId)) {
      if (!newState.channelId) {
        player.handleExternalDisconnect();
        return;
      }
      const ch = newState.channel;
      if (ch) {
        player.updateVoiceChannelMembers(this.countHumansInChannel(ch), ch.name);
      }
      return;
    }

    // Case 2: Another member joined/left the bot's current voice channel
    if (!botChannelId) return;
    if (oldState.channelId !== botChannelId && newState.channelId !== botChannelId) return;

    const channel = guild.channels.cache.get(botChannelId);
    if (channel?.isVoiceBased()) {
      player.updateVoiceChannelMembers(this.countHumansInChannel(channel), channel.name);
    }
  }

  // ==================== Web API Helpers ====================

  listGuildSummaries(): PlatformGuildSummary[] {
    if (!this.ready) return [];
    return [...this.client.guilds.cache.values()].map((guild) => {
      const snap = this.players.getOrCreate(guild.id).getSnapshot();
      const textChannels = [...guild.channels.cache.values()]
        .filter((c) => c.type === ChannelType.GuildText)
        .map((c) => ({ id: c.id, name: c.name }));
      const voiceChannels = [...guild.channels.cache.values()]
        .filter((c) => c.type === ChannelType.GuildVoice || c.type === ChannelType.GuildStageVoice)
        .map((c) => ({
          id: c.id,
          name: c.name,
          memberCount: c.isVoiceBased() ? this.countHumansInChannel(c) : 0,
        }));
      const roles = [...guild.roles.cache.values()]
        .filter((r) => !r.managed && r.id !== guild.id)
        .sort((a, b) => b.position - a.position)
        .map((r) => ({ id: r.id, name: r.name }));

      return {
        id: guild.id,
        platform: 'discord' as const,
        rawGuildId: guild.id,
        name: guild.name,
        iconUrl: guild.iconURL({ size: 128 }),
        memberCount: guild.memberCount,
        status: snap.status,
        voiceChannelId: snap.voiceChannelId,
        voiceChannelName: snap.voiceChannelName,
        currentTrackTitle: snap.currentTrack?.title ?? null,
        queueLength: snap.queue.length,
        textChannels,
        voiceChannels,
        roles,
      };
    });
  }

  async joinVoiceChannelById(guildId: string, voiceChannelId: string): Promise<{ channelName: string }> {
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) throw new Error('找不到指定的伺服器。');
    const channel = await guild.channels.fetch(voiceChannelId);
    if (!channel || !channel.isVoiceBased()) {
      throw new Error('指定的頻道不是語音頻道。');
    }

    const player = this.players.getOrCreate(guildId);
    await player.join({
      channelId: channel.id,
      channelName: channel.name,
      adapterCreator: guild.voiceAdapterCreator,
      humanCount: this.countHumansInChannel(channel),
    });

    return { channelName: channel.name };
  }

  // ==================== Permissions Helper ====================

  private checkControlPermission(member: GuildMember, guildId: string): string | null {
    const settings = this.db.getGuildSettings(guildId);
    if (!settings.djRoleId) return null;
    if (member.permissions.has(PermissionFlagsBits.ManageGuild) || member.permissions.has(PermissionFlagsBits.Administrator)) {
      return null;
    }
    if (member.roles.cache.has(settings.djRoleId)) {
      return null;
    }
    return `⚠️ 本伺服器已設定 DJ 身分組限制（<@&${settings.djRoleId}>），你沒有執行此操作的權限。`;
  }

  private checkSameVoiceChannel(
    member: GuildMember | null | undefined,
    guildId: string,
  ): string | null {
    const settings = this.db.getGuildSettings(guildId);
    if (!settings.requireSameVoiceChannel) return null;
    const botVoiceChannelId = this.players.get(guildId)?.getVoiceChannelId() ?? null;
    if (!botVoiceChannelId) return null;
    const userVoiceChannelId = member?.voice?.channel?.id ?? null;
    if (userVoiceChannelId === botVoiceChannelId) return null;
    return `⚠️ 本伺服器已開啟「同語音頻道操作限制」，請先加入機器人所在的語音頻道（<#${botVoiceChannelId}>）再進行操作。`;
  }

  private checkPlaybackControlAccess(member: GuildMember, guildId: string): string | null {
    return (
      this.checkControlPermission(member, guildId) ??
      this.checkSameVoiceChannel(member, guildId)
    );
  }

  private checkWebAccessPermission(member: GuildMember, guildId: string): string | null {
    if (
      member.permissions?.has(PermissionFlagsBits.ManageGuild) ||
      member.permissions?.has(PermissionFlagsBits.Administrator)
    ) {
      return null;
    }
    const settings = this.db.getGuildSettings(guildId);
    if (settings.webAccessRoleId && member.roles?.cache?.has(settings.webAccessRoleId)) {
      return null;
    }
    if (settings.webAccessRoleId) {
      return `⚠️ 只有擁有 <@&${settings.webAccessRoleId}> 身分組或管理伺服器權限的成員才能取得限時網頁連結。`;
    }
    return '⚠️ 本伺服器尚未設定限時網頁存取身分組，目前僅限管理員取得限時網頁連結。';
  }

  private async ensureUserVoiceAndJoin(member: GuildMember, guildId: string): Promise<VoiceBasedChannel> {
    const voiceChannel = member.voice.channel;
    if (!voiceChannel) {
      throw new Error('請先加入一個語音頻道再操作音樂播放。');
    }
    const player = this.players.getOrCreate(guildId);
    if (player.getVoiceChannelId()) {
      const sameVcErr = this.checkSameVoiceChannel(member, guildId);
      if (sameVcErr) {
        throw new Error(sameVcErr.replace(/^⚠️\s*/, ''));
      }
    } else {
      await player.join({
        channelId: voiceChannel.id,
        channelName: voiceChannel.name,
        adapterCreator: member.guild.voiceAdapterCreator,
        humanCount: this.countHumansInChannel(voiceChannel),
      });
    }
    return voiceChannel;
  }

  // ==================== Control Channel Direct Link Input ====================

  async handleControlChannelMessage(message: Message): Promise<void> {
    if (message.author.bot || !message.guild || !message.member) return;
    const settings = this.db.getGuildSettings(message.guild.id);
    if (!settings.controlChannelId || message.channel.id !== settings.controlChannelId) return;
    if (!settings.controlChannelDirectRequest) return;

    const query = message.content.trim();
    if (!query) {
      // No text query (e.g. image/sticker only): clean immediately since no notice will be sent
      await message.delete().catch(() => undefined);
      return;
    }

    const guildId = message.guild.id;
    const actorName = message.member.displayName || message.author.username;

    try {
      const voiceChannel = await this.ensureUserVoiceAndJoin(message.member, guildId);
      const { query: resolvedQuery, analysis } = await this.ytdlp.prepareQuery(query);
      const modeErr = validateQueryForMode(analysis, settings.playbackSourceMode);
      if (modeErr) {
        await this.sendTemporaryChannelNotice(
          message.channel,
          `⚠️ <@${message.author.id}> ${modeErr}`,
          10,
          message,
        );
        return;
      }

      if (analysis.isPlaylist) {
        const playlist = await this.ytdlp.inspectPlaylist(resolvedQuery);
        if (playlist.entries.length === 0) {
          await this.sendTemporaryChannelNotice(
            message.channel,
            `❌ <@${message.author.id}> 此合輯連結中沒有可播放的曲目。`,
            8,
            message,
          );
          return;
        }
        const session = this.playlistStore.create({
          guildId,
          userId: message.author.id,
          userName: actorName,
          voiceChannelId: voiceChannel.id,
          playlist,
          headerNotice: `<@${message.author.id}> 請選擇要從合輯加入的曲目（此選單將於 2 分鐘後自動清理）：`,
        });
        const payload = buildPlaylistPickerPayload(session, 0);
        if ('send' in message.channel) {
          const sent = await message.channel.send(payload);
          const timeout = schedulePairedDelete([sent, message], 120_000, () => {
            this.controlPickerCleanups.delete(session.id);
          });
          this.controlPickerCleanups.set(session.id, { sourceMessage: message, timeout });
        } else {
          await message.delete().catch(() => undefined);
        }
        return;
      }

      const track = await this.ytdlp.resolveSingleTrack(
        resolvedQuery,
        {
          id: message.author.id,
          name: actorName,
        },
        { sourceMode: settings.playbackSourceMode },
      );
      const player = this.players.getOrCreate(guildId);
      const { added } = player.enqueue([track]);

      if (added.length > 0) {
        await this.actionLogs.log({
          guildId,
          actorId: message.author.id,
          actorName,
          source: 'discord',
          action: '控制頻道直接點歌',
          details: `已加入「${track.title}」(${formatDuration(track.durationSec)})`,
        });
        await this.sendTemporaryChannelNotice(
          message.channel,
          `✅ <@${message.author.id}> 已加入佇列：**${truncate(track.title, 70)}** \`[${formatDuration(track.durationSec)}]\`（背景緩存中）`,
          Math.min(10, settings.actionReplyDeleteSec),
          message,
        );
      } else {
        await this.sendTemporaryChannelNotice(
          message.channel,
          `⚠️ <@${message.author.id}> 佇列已達上限。`,
          8,
          message,
        );
      }
    } catch (err) {
      await this.sendTemporaryChannelNotice(
        message.channel,
        `❌ <@${message.author.id}> 點歌失敗：${(err as Error).message}`,
        8,
        message,
      );
    }
  }

  async handleControlPanelReaction(
    reaction: MessageReaction | PartialMessageReaction,
    user: User | PartialUser,
  ): Promise<void> {
    if (this.client.user?.id && user.id === this.client.user.id) return;
    const guildId = reaction.message.guildId;
    if (!guildId) return;

    const settings = this.db.getGuildSettings(guildId);
    if (!settings.controlPanelRemoveReactions) return;
    if (!settings.controlChannelId || !settings.controlMessageId) return;
    if (
      reaction.message.channelId !== settings.controlChannelId ||
      reaction.message.id !== settings.controlMessageId
    ) {
      return;
    }

    await reaction.remove().catch(() => undefined);
  }

  private async sendTemporaryChannelNotice(
    channel: Message['channel'],
    content: string,
    seconds = 8,
    linkedMessage?: Message,
  ): Promise<void> {
    if (!('send' in channel)) {
      await linkedMessage?.delete().catch(() => undefined);
      return;
    }
    try {
      const msg = await channel.send(buildV2NoticePayload(content));
      schedulePairedDelete([msg, linkedMessage], seconds * 1000);
    } catch {
      await linkedMessage?.delete().catch(() => undefined);
    }
  }

  private scheduleControlPickerCleanup(
    sessionId: string,
    guildId: string,
    interaction: ButtonInteraction | StringSelectMenuInteraction,
    delayMs = 6000,
  ): void {
    const pending = this.controlPickerCleanups.get(sessionId);
    if (pending) {
      clearTimeout(pending.timeout);
      this.controlPickerCleanups.delete(sessionId);
    }

    const settings = this.db.getGuildSettings(guildId);
    if (
      settings.controlChannelId &&
      interaction.channelId === settings.controlChannelId &&
      !interaction.message.flags.has(MessageFlags.Ephemeral)
    ) {
      schedulePairedDelete([interaction.message, pending?.sourceMessage], delayMs);
    } else if (pending?.sourceMessage) {
      pending.sourceMessage.delete().catch(() => undefined);
    }
  }

  // ==================== Interaction Router ====================

  private async handleInteraction(interaction: Parameters<Client['on']>[1] extends never ? never : any): Promise<void> {
    try {
      if (interaction.isChatInputCommand()) {
        await this.handleSlashCommand(interaction);
        return;
      }
      if (interaction.isButton()) {
        if (
          await handleSettingsPanelInteraction(interaction, {
            config: this.config,
            db: this.db,
            players: this.players,
            actionLogs: this.actionLogs,
            panelManager: this.panelManager,
            checkPlaybackAccess: (inter) =>
              inter.guildId && inter.member
                ? this.checkPlaybackControlAccess(inter.member as GuildMember, inter.guildId)
                : null,
            checkWebAccess: (inter) =>
              inter.guildId && inter.member
                ? this.checkWebAccessPermission(inter.member as GuildMember, inter.guildId)
                : '⚠️ 無法驗證伺服器身分組權限。',
          })
        ) {
          return;
        }
        if (
          await handleQueueManagerInteraction(interaction, this.players, this.actionLogs, (inter) =>
            inter.guildId && inter.member
              ? this.checkPlaybackControlAccess(inter.member as GuildMember, inter.guildId)
              : '⚠️ 無法驗證伺服器身分。',
          )
        ) {
          return;
        }
        if (
          await handlePlaylistPickerInteraction(
            interaction,
            this.playlistStore,
            this.actionLogs,
            (sess, entries, inter) => this.enqueuePlaylistSelection(sess, entries, inter),
            (sess, inter) => this.scheduleControlPickerCleanup(sess.id, sess.guildId, inter),
          )
        ) {
          return;
        }
        await this.handlePlayerButton(interaction);
        return;
      }
      if (interaction.isStringSelectMenu()) {
        if (
          await handleQueueManagerInteraction(interaction, this.players, this.actionLogs, (inter) =>
            inter.guildId && inter.member
              ? this.checkPlaybackControlAccess(inter.member as GuildMember, inter.guildId)
              : '⚠️ 無法驗證伺服器身分。',
          )
        ) {
          return;
        }
        if (
          await handlePlaylistPickerInteraction(
            interaction,
            this.playlistStore,
            this.actionLogs,
            (sess, entries, inter) => this.enqueuePlaylistSelection(sess, entries, inter),
            (sess, inter) => this.scheduleControlPickerCleanup(sess.id, sess.guildId, inter),
          )
        ) {
          return;
        }
        if (interaction.customId.startsWith('searchpick:')) {
          await this.handleSearchPick(interaction);
          return;
        }
        return;
      }
      if (interaction.isModalSubmit()) {
        if (interaction.customId === 'modal:add_track') {
          await this.handleAddTrackModal(interaction);
        }
      }
    } catch (err) {
      console.error('[Discord] 處理互動發生錯誤:', err);
      if (interaction.isRepliable()) {
        await this.actionLogs.replyNotice(interaction, `❌ 操作失敗：${(err as Error).message}`, 'error')
          .catch(() => undefined);
      }
    }
  }

  private async enqueuePlaylistSelection(
    session: PlaylistPickerSession,
    entries: PlaylistEntry[],
    interaction: ButtonInteraction | StringSelectMenuInteraction,
  ): Promise<boolean> {
    const player = this.players.getOrCreate(session.guildId);

    if (session.target === 'default_playlist') {
      if (!session.defaultPlaylistId) throw new Error('找不到匯入目標，請重新開啟選單。');
      const target = this.db.getDefaultPlaylist(session.guildId, session.defaultPlaylistId);
      const now = Date.now();
      const { added, skippedDuplicates, rejectedLimit } = this.db.addDefaultPlaylistTracks(
        session.guildId,
        entries.map((e) => ({
          trackKey: e.trackKey,
          title: e.title,
          author: e.author,
          url: e.url,
          durationSec: e.durationSec,
          thumbnail: e.thumbnail,
          source: session.playlist.source,
          addedById: session.userId,
          addedByName: session.userName,
          addedAt: now,
        })),
        target.id,
      );

      player.onDefaultPlaylistChanged(target.id);
      this.panelManager.scheduleRefresh(session.guildId, 200);

      const extras: string[] = [];
      if (skippedDuplicates > 0) extras.push(`略過 ${skippedDuplicates} 首重複`);
      if (rejectedLimit > 0) extras.push(`超出上限略過 ${rejectedLimit} 首`);
      const extraText = extras.length > 0 ? `（${extras.join('，')}）` : '';

      const summary =
        added.length === 1
          ? `已從「${truncate(session.playlist.title, 40)}」將「${truncate(added[0].title, 50)}」加入預設播放清單「${escapeMarkdown(target.name)}」${extraText}`
          : `已從「${truncate(session.playlist.title, 40)}」加入 ${added.length} 首曲目至預設播放清單「${escapeMarkdown(target.name)}」${extraText}`;

      await this.actionLogs.log({
        guildId: session.guildId,
        actorId: session.userId,
        actorName: session.userName,
        source: 'discord',
        action: '從合輯匯入預設播放清單',
        details: summary,
      });

      await this.actionLogs.updateNotice(
        interaction,
        added.length > 0 ? `✅ ${summary}` : `⚠️ 未新增任何新曲目${extraText}`,
        added.length > 0 ? 'success' : 'warning',
      );
      return true;
    }

    const sameVcErr = this.checkSameVoiceChannel(
      interaction.member as GuildMember | null | undefined,
      session.guildId,
    );
    if (sameVcErr) {
      await this.actionLogs.replyNotice(interaction, sameVcErr, 'warning');
      return false;
    }

    if (!player.getVoiceChannelId() && session.voiceChannelId) {
      await this.joinVoiceChannelById(session.guildId, session.voiceChannelId);
    }

    const tracks = playlistEntriesToTracks(
      entries,
      { id: session.userId, name: session.userName },
      session.playlist.source,
    );
    const { added, rejectedCount } = player.enqueue(tracks);

    const summary =
      added.length === 1
        ? `已從「${truncate(session.playlist.title, 40)}」加入「${truncate(added[0].title, 50)}」`
        : `已從「${truncate(session.playlist.title, 40)}」加入 ${added.length} 首曲目${rejectedCount > 0 ? `（另有 ${rejectedCount} 首因佇列已滿略過）` : ''}`;

    await this.actionLogs.log({
      guildId: session.guildId,
      actorId: session.userId,
      actorName: session.userName,
      source: 'discord',
      action: '從合輯選單加入曲目',
      details: summary,
    });

    await this.actionLogs.updateNotice(interaction, `✅ ${summary}（已排程背景預先緩存）`, 'success');

    // If this picker lived inside the dedicated control channel as a normal message, clean it & source link up after 6s
    this.scheduleControlPickerCleanup(session.id, session.guildId, interaction);
    return true;
  }

  // ==================== Player Panel Buttons & Modal ====================

  private resolvePanelJoinTarget(member: GuildMember, currentId: string | null):
    | { channel: VoiceBasedChannel }
    | { message: string; style: 'warning' | 'info' } {
    const target = member.voice.channel;
    if (currentId) {
      const current = member.guild.channels.cache.get(currentId);
      if (!current?.isVoiceBased() || currentId === target?.id || this.countHumansInChannel(current) > 0) {
        return { message: `ℹ️ 機器人已在語音頻道：**${current?.name ?? currentId}**`, style: 'info' };
      }
    }
    if (!target) {
      return { message: '⚠️ 請先加入一個語音頻道再操作音樂播放。', style: 'warning' };
    }
    if (!target.joinable) {
      return { message: `⚠️ 機器人沒有權限加入語音頻道：**${target.name}**（或頻道人數已滿）。`, style: 'warning' };
    }
    return { channel: target };
  }

  private async handlePlayerButton(interaction: ButtonInteraction): Promise<void> {
    if (!interaction.guildId || !interaction.member) return;
    const guildId = interaction.guildId;
    const member = interaction.member as GuildMember;
    const action = interaction.customId.replace('player:', '');

    if (action === 'manage_queue') {
      await openEphemeralQueueManager(interaction, this.players);
      return;
    }

    if (action === 'settings') {
      await openEphemeralSettingsPanel(interaction, {
        db: this.db,
        checkWebAccess: (inter) =>
          inter.guildId && inter.member
            ? this.checkWebAccessPermission(inter.member as GuildMember, inter.guildId)
            : '⚠️ 無法驗證伺服器身分組權限。',
      });
      return;
    }

    if (action === 'add_modal') {
      const sameVcErr = this.checkSameVoiceChannel(member, guildId);
      if (sameVcErr) {
        await this.actionLogs.replyNotice(interaction, sameVcErr, 'warning');
        return;
      }
      const modal = new ModalBuilder()
        .setCustomId('modal:add_track')
        .setTitle('貼上音樂連結或關鍵字點歌');

      const input = new TextInputBuilder()
        .setCustomId('query')
        .setLabel('連結（支援 &list= 合輯）或歌名')
        .setPlaceholder('https://www.youtube.com/watch?v=...&list=... 或輸入歌名')
        .setStyle(TextInputStyle.Short)
        .setRequired(true);

      modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
      await interaction.showModal(modal);
      return;
    }

    if (action === 'join') {
      const player = this.players.getOrCreate(guildId);
      const target = this.resolvePanelJoinTarget(member, player.getVoiceChannelId());
      if ('message' in target) {
        this.panelManager.scheduleRefresh(guildId, 100);
        await this.actionLogs.replyNotice(interaction, target.message, target.style);
        return;
      }

      const settings = this.db.getGuildSettings(guildId);
      const deferEphemeral =
        settings.actionReplyMode === 'ephemeral' || settings.actionReplyMode === 'silent';
      await interaction.deferReply(deferEphemeral ? { flags: MessageFlags.Ephemeral } : undefined);

      const latestTarget = this.resolvePanelJoinTarget(member, player.getVoiceChannelId());
      if ('message' in latestTarget) {
        this.panelManager.scheduleRefresh(guildId, 100);
        await this.actionLogs.replyNotice(interaction, latestTarget.message, latestTarget.style);
        return;
      }

      const voiceChannel = latestTarget.channel;
      await player.join({
        channelId: voiceChannel.id,
        channelName: voiceChannel.name,
        adapterCreator: member.guild.voiceAdapterCreator,
        humanCount: this.countHumansInChannel(voiceChannel),
      });

      const actorName = member.displayName || interaction.user.username;
      await this.actionLogs.log({
        guildId,
        actorId: interaction.user.id,
        actorName,
        source: 'discord',
        action: '加入語音頻道',
        details: `已加入語音頻道 ${voiceChannel.name}`,
      });
      await this.actionLogs.replyFeedback(
        interaction,
        guildId,
        `🔊 已加入語音頻道：**${voiceChannel.name}**`,
      );
      return;
    }

    const permErr = this.checkPlaybackControlAccess(member, guildId);
    if (permErr) {
      await this.actionLogs.replyNotice(interaction, permErr, 'warning');
      return;
    }

    const player = this.players.getOrCreate(guildId);
    const actorName = member.displayName || interaction.user.username;
    let feedback = '';
    let logAction = '';

    switch (action) {
      case 'toggle': {
        const res = player.togglePause();
        feedback = res === 'paused' ? '⏸️ 已暫停播放' : res === 'playing' ? '▶️ 已繼續播放' : '⏹️ 目前沒有可播放的曲目';
        logAction = res === 'paused' ? '暫停播放' : '繼續播放';
        break;
      }
      case 'skip': {
        const skipped = await player.skip(1);
        feedback = skipped ? `⏭️ 已跳過「${truncate(skipped.title, 50)}」` : '⚠️ 目前沒有正在播放的曲目';
        logAction = '跳過曲目';
        break;
      }
      case 'previous': {
        const prev = await player.previous();
        feedback = prev ? `⏮️ 播放「${truncate(prev.title, 50)}」` : '⚠️ 沒有上一首紀錄';
        logAction = '上一首/重播';
        break;
      }
      case 'stop': {
        player.stop();
        feedback = '⏹️ 已停止播放並清空佇列';
        logAction = '停止播放';
        break;
      }
      case 'loop': {
        const mode = player.cycleLoopMode();
        const label = mode === 'off' ? '關閉' : mode === 'queue' ? '佇列循環' : '單曲循環';
        feedback = `🔁 循環模式已切換為：**${label}**`;
        logAction = '切換循環模式';
        break;
      }
      case 'vol_down': {
        const vol = player.setVolume(player.getSnapshot().volume - 10);
        feedback = `🔉 音量已調整為 **${vol}%**`;
        logAction = '調整音量';
        break;
      }
      case 'vol_up': {
        const vol = player.setVolume(player.getSnapshot().volume + 10);
        feedback = `🔊 音量已調整為 **${vol}%**`;
        logAction = '調整音量';
        break;
      }
      case 'shuffle': {
        const count = player.shuffleQueue();
        feedback = `🔀 已打亂 ${count} 首待播曲目`;
        logAction = '打亂佇列';
        break;
      }
      default:
        return;
    }

    if (logAction) {
      await this.actionLogs.log({
        guildId,
        actorId: interaction.user.id,
        actorName,
        source: 'discord',
        action: logAction,
        details: feedback,
      });
    }

    await this.actionLogs.replyFeedback(interaction, guildId, feedback);
  }

  private async handleAddTrackModal(interaction: ModalSubmitInteraction): Promise<void> {
    if (!interaction.guildId || !interaction.member) return;
    const query = interaction.fields.getTextInputValue('query').trim();
    await this.processPlayRequest(interaction, query, false);
  }

  private async processPlayRequest(
    interaction: ChatInputCommandInteraction | ModalSubmitInteraction,
    query: string,
    playNext: boolean,
  ): Promise<void> {
    if (!interaction.guildId || !interaction.member) return;
    const guildId = interaction.guildId;
    const member = interaction.member as GuildMember;
    const actorName = member.displayName || interaction.user.username;

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const voiceChannel = await this.ensureUserVoiceAndJoin(member, guildId);
    const settings = this.db.getGuildSettings(guildId);
    const { query: resolvedQuery, analysis } = await this.ytdlp.prepareQuery(query);
    const modeErr = validateQueryForMode(analysis, settings.playbackSourceMode);
    if (modeErr) {
      await this.actionLogs.replyNotice(interaction, `⚠️ ${modeErr}`, 'warning');
      return;
    }

    // Handle &list= or playlist URLs with interactive track picker!
    if (analysis.isPlaylist) {
      const playlist = await this.ytdlp.inspectPlaylist(resolvedQuery);
      if (playlist.entries.length === 0) {
        await this.actionLogs.replyNotice(interaction, '❌ 此合輯連結中找不到任何可播放的曲目。', 'error');
        return;
      }
      const session = this.playlistStore.create({
        guildId,
        userId: interaction.user.id,
        userName: actorName,
        voiceChannelId: voiceChannel.id,
        playlist,
      });
      await interaction.editReply(buildPlaylistPickerPayload(session, 0));
      return;
    }

    const track = await this.ytdlp.resolveSingleTrack(
      resolvedQuery,
      {
        id: interaction.user.id,
        name: actorName,
      },
      { sourceMode: settings.playbackSourceMode },
    );
    const player = this.players.getOrCreate(guildId);
    const { added } = player.enqueue([track], playNext);

    if (added.length === 0) {
      await this.actionLogs.replyNotice(interaction, '⚠️ 佇列已達上限，無法新增曲目。', 'warning');
      return;
    }

    const msg = `✅ 已${playNext ? '插播' : '加入佇列'}：**${truncate(track.title, 70)}** \`[${formatDuration(track.durationSec)}]\`（已開始背景預先緩存）`;
    await this.actionLogs.log({
      guildId,
      actorId: interaction.user.id,
      actorName,
      source: 'discord',
      action: playNext ? '插播點歌' : '點歌加入佇列',
      details: `${track.title} (${formatDuration(track.durationSec)})`,
    });

    await this.actionLogs.replyFeedback(interaction, guildId, msg);
  }

  // ==================== Search Select Menu ====================

  private async handleSearchPick(interaction: StringSelectMenuInteraction): Promise<void> {
    if (!interaction.guildId) return;
    const sessionId = interaction.customId.replace('searchpick:', '');
    const sess = this.searchSessions.get(sessionId);
    if (!sess) {
      await this.actionLogs.replyNotice(interaction, '⚠️ 搜尋選單已過期，請重新搜尋。', 'warning');
      return;
    }
    if (interaction.user.id !== sess.userId) {
      await this.actionLogs.replyNotice(interaction, '⚠️ 只有發起搜尋的使用者可以選擇。', 'warning');
      return;
    }

    const sameVcErr = this.checkSameVoiceChannel(
      interaction.member as GuildMember | null | undefined,
      sess.guildId,
    );
    if (sameVcErr) {
      await this.actionLogs.replyNotice(interaction, sameVcErr, 'warning');
      return;
    }

    const chosen = interaction.values
      .map((v) => sess.entries[Number.parseInt(v, 10)])
      .filter((e): e is PlaylistEntry => Boolean(e));

    this.searchSessions.delete(sessionId);

    const player = this.players.getOrCreate(sess.guildId);
    if (!player.getVoiceChannelId()) {
      await this.joinVoiceChannelById(sess.guildId, sess.voiceChannelId);
    }

    const actorName = (interaction.member as GuildMember)?.displayName || interaction.user.username;
    const tracks = playlistEntriesToTracks(
      chosen,
      { id: interaction.user.id, name: actorName },
      sess.source,
    );
    const { added } = player.enqueue(tracks);

    const summary = `已從搜尋結果加入 ${added.length} 首曲目：${added.map((t) => `「${truncate(t.title, 40)}」`).join('、')}`;
    await this.actionLogs.log({
      guildId: sess.guildId,
      actorId: interaction.user.id,
      actorName,
      source: 'discord',
      action: '搜尋點歌',
      details: summary,
    });

    await this.actionLogs.updateNotice(interaction, `✅ ${summary}`, 'success');
  }

  // ==================== Slash Commands ====================

  private async handleSlashCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!interaction.guildId || !interaction.member) {
      await this.actionLogs.replyNotice(interaction, '❌ 此指令僅限在伺服器中使用。', 'error');
      return;
    }

    const guildId = interaction.guildId;
    const member = interaction.member as GuildMember;
    const actorName = member.displayName || interaction.user.username;
    const player = this.players.getOrCreate(guildId);

    switch (interaction.commandName) {
      case 'play': {
        const query = interaction.options.getString('query', true);
        const next = interaction.options.getBoolean('next') ?? false;
        await this.processPlayRequest(interaction, query, next);
        return;
      }

      case 'search': {
        const query = interaction.options.getString('query', true);
        const requestedSource = (interaction.options.getString('source') ?? 'auto') as
          | 'auto'
          | 'youtube'
          | 'spotify';
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const settings = this.db.getGuildSettings(guildId);

        let searchSource: 'youtube' | 'spotify';
        if (requestedSource === 'auto') {
          searchSource = settings.playbackSourceMode === 'spotify' ? 'spotify' : 'youtube';
        } else {
          if (requestedSource === 'spotify' && settings.playbackSourceMode === 'youtube') {
            await this.actionLogs.replyNotice(
              interaction,
              '⚠️ 目前伺服器為「YouTube 模式」，請先至設定切換為「Spotify 模式」或「雙模式」才能搜尋 Spotify。',
              'warning',
            );
            return;
          }
          if (requestedSource === 'youtube' && settings.playbackSourceMode === 'spotify') {
            await this.actionLogs.replyNotice(
              interaction,
              '⚠️ 目前伺服器為「Spotify 模式」，若需搜尋 YouTube 請先切換為「雙模式」。',
              'warning',
            );
            return;
          }
          searchSource = requestedSource;
        }

        const voiceChannel = await this.ensureUserVoiceAndJoin(member, guildId);
        const results = await this.ytdlp.searchTracks(query, 10, searchSource);
        if (results.length === 0) {
          await this.actionLogs.replyNotice(interaction, '❌ 找不到相關歌曲。', 'error');
          return;
        }
        const sessionId = crypto.randomBytes(6).toString('hex');
        this.searchSessions.set(sessionId, {
          userId: interaction.user.id,
          guildId,
          voiceChannelId: voiceChannel.id,
          source: searchSource,
          entries: results,
          createdAt: Date.now(),
        });

        await interaction.editReply(buildSearchPickerPayload(sessionId, query, results));
        return;
      }

      case 'join': {
        const vc = await this.ensureUserVoiceAndJoin(member, guildId);
        await this.actionLogs.log({
          guildId,
          actorId: interaction.user.id,
          actorName,
          source: 'discord',
          action: '加入語音頻道',
          details: `已加入語音頻道 ${vc.name}`,
        });
        await this.actionLogs.replyFeedback(interaction, guildId, `🔊 已加入語音頻道：**${vc.name}**`);
        return;
      }

      case 'leave': {
        const permErr = this.checkPlaybackControlAccess(member, guildId);
        if (permErr) {
          await this.actionLogs.replyNotice(interaction, permErr, 'warning');
          return;
        }
        player.disconnect(false);
        await this.actionLogs.log({
          guildId,
          actorId: interaction.user.id,
          actorName,
          source: 'discord',
          action: '離開語音頻道',
          details: '已離開語音頻道並保留佇列',
        });
        await this.actionLogs.replyFeedback(interaction, guildId, '👋 已離開語音頻道（佇列已保留）。');
        return;
      }

      case 'pause': {
        const permErr = this.checkPlaybackControlAccess(member, guildId);
        if (permErr) {
          await this.actionLogs.replyNotice(interaction, permErr, 'warning');
          return;
        }
        const ok = player.pause();
        const msg = ok ? '⏸️ 已暫停播放' : '⚠️ 目前沒有正在播放的音樂';
        if (ok) {
          await this.actionLogs.log({ guildId, actorId: interaction.user.id, actorName, source: 'discord', action: '暫停播放', details: msg });
        }
        await this.actionLogs.replyFeedback(interaction, guildId, msg);
        return;
      }

      case 'resume': {
        const permErr = this.checkPlaybackControlAccess(member, guildId);
        if (permErr) {
          await this.actionLogs.replyNotice(interaction, permErr, 'warning');
          return;
        }
        const ok = player.resume();
        const msg = ok ? '▶️ 已繼續播放' : '⚠️ 目前沒有可繼續的曲目';
        if (ok) {
          await this.actionLogs.log({ guildId, actorId: interaction.user.id, actorName, source: 'discord', action: '繼續播放', details: msg });
        }
        await this.actionLogs.replyFeedback(interaction, guildId, msg);
        return;
      }

      case 'skip': {
        const permErr = this.checkPlaybackControlAccess(member, guildId);
        if (permErr) {
          await this.actionLogs.replyNotice(interaction, permErr, 'warning');
          return;
        }
        const count = interaction.options.getInteger('count') ?? 1;
        const skipped = await player.skip(count);
        const msg = skipped ? `⏭️ 已跳過 ${count} 首（目前曲目：${truncate(skipped.title, 50)}）` : '⚠️ 目前沒有正在播放的曲目';
        if (skipped) {
          await this.actionLogs.log({ guildId, actorId: interaction.user.id, actorName, source: 'discord', action: '跳過曲目', details: msg });
        }
        await this.actionLogs.replyFeedback(interaction, guildId, msg);
        return;
      }

      case 'previous': {
        const permErr = this.checkPlaybackControlAccess(member, guildId);
        if (permErr) {
          await this.actionLogs.replyNotice(interaction, permErr, 'warning');
          return;
        }
        const prev = await player.previous();
        const msg = prev ? `⏮️ 開始播放：**${truncate(prev.title, 60)}**` : '⚠️ 沒有上一首紀錄';
        if (prev) {
          await this.actionLogs.log({ guildId, actorId: interaction.user.id, actorName, source: 'discord', action: '上一首/重播', details: msg });
        }
        await this.actionLogs.replyFeedback(interaction, guildId, msg);
        return;
      }

      case 'stop': {
        const permErr = this.checkPlaybackControlAccess(member, guildId);
        if (permErr) {
          await this.actionLogs.replyNotice(interaction, permErr, 'warning');
          return;
        }
        player.stop();
        await this.actionLogs.log({ guildId, actorId: interaction.user.id, actorName, source: 'discord', action: '停止播放', details: '已停止播放並清空佇列' });
        await this.actionLogs.replyFeedback(interaction, guildId, '⏹️ 已停止播放並清空佇列。');
        return;
      }

      case 'seek': {
        const permErr = this.checkPlaybackControlAccess(member, guildId);
        if (permErr) {
          await this.actionLogs.replyNotice(interaction, permErr, 'warning');
          return;
        }
        const raw = interaction.options.getString('time', true);
        const sec = parseTimeToSeconds(raw);
        if (sec === null) {
          await this.actionLogs.replyNotice(interaction, '❌ 時間格式不正確，請輸入例如 `1:30` 或 `90`。', 'error');
          return;
        }
        const ok = await player.seek(sec);
        const msg = ok ? `⏩ 已跳轉至 **${formatDuration(sec)}**` : '⚠️ 目前沒有正在播放的曲目';
        if (ok) {
          await this.actionLogs.log({ guildId, actorId: interaction.user.id, actorName, source: 'discord', action: '跳轉進度', details: msg });
        }
        await this.actionLogs.replyFeedback(interaction, guildId, msg);
        return;
      }

      case 'volume': {
        const permErr = this.checkPlaybackControlAccess(member, guildId);
        if (permErr) {
          await this.actionLogs.replyNotice(interaction, permErr, 'warning');
          return;
        }
        const vol = player.setVolume(interaction.options.getInteger('percent', true));
        await this.actionLogs.log({ guildId, actorId: interaction.user.id, actorName, source: 'discord', action: '調整音量', details: `音量設為 ${vol}%` });
        await this.actionLogs.replyFeedback(interaction, guildId, `🔊 音量已調整為 **${vol}%**`);
        return;
      }

      case 'loop': {
        const permErr = this.checkPlaybackControlAccess(member, guildId);
        if (permErr) {
          await this.actionLogs.replyNotice(interaction, permErr, 'warning');
          return;
        }
        const mode = interaction.options.getString('mode', true) as LoopMode;
        player.setLoopMode(mode);
        const label = mode === 'off' ? '關閉' : mode === 'track' ? '單曲循環' : '佇列循環';
        await this.actionLogs.log({ guildId, actorId: interaction.user.id, actorName, source: 'discord', action: '設定循環模式', details: label });
        await this.actionLogs.replyFeedback(interaction, guildId, `🔁 循環模式已設定為：**${label}**`);
        return;
      }

      case 'shuffle': {
        const permErr = this.checkPlaybackControlAccess(member, guildId);
        if (permErr) {
          await this.actionLogs.replyNotice(interaction, permErr, 'warning');
          return;
        }
        const count = player.shuffleQueue();
        await this.actionLogs.log({ guildId, actorId: interaction.user.id, actorName, source: 'discord', action: '打亂佇列', details: `共 ${count} 首` });
        await this.actionLogs.replyFeedback(interaction, guildId, `🔀 已隨機打亂 **${count}** 首待播曲目。`);
        return;
      }

      case 'nowplaying': {
        const snap = player.getSnapshot();
        const settings = this.db.getGuildSettings(guildId);
        const payload = renderPlayerPanel(snap, settings, { isControlChannel: false });
        await interaction.reply(toEphemeralV2(payload));
        return;
      }

      case 'queue': {
        const snap = player.getSnapshot();
        await interaction.reply(buildQueueViewPayload(snap));
        return;
      }

      case 'remove': {
        const permErr = this.checkPlaybackControlAccess(member, guildId);
        if (permErr) {
          await this.actionLogs.replyNotice(interaction, permErr, 'warning');
          return;
        }
        const index = interaction.options.getInteger('index', true) - 1;
        const removed = player.removeTracksByIndices([index]);
        if (removed.length === 0) {
          await this.actionLogs.replyNotice(interaction, '⚠️ 找不到該序號的曲目。', 'warning');
          return;
        }
        const msg = `🗑️ 已移除第 ${index + 1} 首：**${truncate(removed[0].title, 60)}**`;
        await this.actionLogs.log({ guildId, actorId: interaction.user.id, actorName, source: 'discord', action: '移除佇列曲目', details: msg });
        await this.actionLogs.replyFeedback(interaction, guildId, msg);
        return;
      }

      case 'move': {
        const permErr = this.checkPlaybackControlAccess(member, guildId);
        if (permErr) {
          await this.actionLogs.replyNotice(interaction, permErr, 'warning');
          return;
        }
        const from = interaction.options.getInteger('from', true) - 1;
        const to = interaction.options.getInteger('to', true) - 1;
        const ok = player.moveTrack(from, to);
        const msg = ok ? `↕️ 已將第 ${from + 1} 首移至第 ${to + 1} 首` : '⚠️ 序號超出佇列範圍';
        if (ok) {
          await this.actionLogs.log({ guildId, actorId: interaction.user.id, actorName, source: 'discord', action: '調整佇列順序', details: msg });
        }
        await this.actionLogs.replyFeedback(interaction, guildId, msg);
        return;
      }

      case 'clear': {
        const permErr = this.checkPlaybackControlAccess(member, guildId);
        if (permErr) {
          await this.actionLogs.replyNotice(interaction, permErr, 'warning');
          return;
        }
        const count = player.clearQueue();
        await this.actionLogs.log({ guildId, actorId: interaction.user.id, actorName, source: 'discord', action: '清空佇列', details: `已清空 ${count} 首` });
        await this.actionLogs.replyFeedback(interaction, guildId, `🗑️ 已清空 ${count} 首待播曲目。`);
        return;
      }

      case 'default-playlist': {
        await this.handleDefaultPlaylistCommand(interaction, guildId, member, actorName);
        return;
      }

      case 'cache': {
        const act = interaction.options.getString('action', true);
        const target = (interaction.options.getString('target') ?? 'all') as 'all' | 'youtube' | 'spotify';
        if (act === 'status') {
          const ytStats = target === 'spotify' ? null : this.cache.getStats();
          const spStats = target === 'youtube' ? null : this.cache.getSpotifyStats();
          await interaction.reply(toEphemeralV2(buildCacheStatusPayload(ytStats, spStats)));
        } else {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const parts: string[] = [];
          if (target === 'all' || target === 'youtube') {
            const ytRes = this.cache.pruneUnused('youtube');
            parts.push(
              `YouTube 緩存：清理 **${ytRes.removedCount}** 筆，釋放 **${formatBytes(ytRes.freedBytes)}**`,
            );
          }
          if (target === 'all' || target === 'spotify') {
            const spRes = this.cache.clearBucket('spotify');
            parts.push(
              `Spotify 快取：清理 **${spRes.removedCount}** 首，釋放 **${formatBytes(spRes.freedBytes)}**`,
            );
          }
          const summary = parts.join('\n');
          await this.actionLogs.log({
            guildId,
            actorId: interaction.user.id,
            actorName,
            source: 'discord',
            action: '清理音樂快取',
            details: summary.replace(/\*\*/g, '').replace(/\n/g, '；'),
          });
          await this.actionLogs.replyNotice(interaction, `🧹 快取清理完成：\n${summary}`, 'success');
        }
        return;
      }

      case 'spotify': {
        await this.handleSpotifyCommand(interaction, guildId, member, actorName);
        return;
      }

      case 'setup-channel': {
        const target = interaction.options.getChannel('channel') ?? interaction.channel;
        if (!target || target.type !== ChannelType.GuildText) {
          await this.actionLogs.replyNotice(interaction, '❌ 請選擇一個文字頻道。', 'error');
          return;
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await this.panelManager.deployControlPanel(guildId, target.id);
        await this.actionLogs.log({
          guildId,
          actorId: interaction.user.id,
          actorName,
          source: 'discord',
          action: '設定播放狀態控制頻道',
          details: `已於 <#${target.id}> 部署常駐播放狀態控制面板`,
        });
        await this.actionLogs.replyNotice(
          interaction,
          `✅ 已於 <#${target.id}> 部署常駐「播放狀態控制面板」！使用者可直接於該頻道底部輸入欄貼上連結點歌。`,
          'success',
        );
        return;
      }

      case 'settings': {
        await this.handleSettingsCommand(interaction, guildId, actorName);
        return;
      }
    }
  }

  private async handleDefaultPlaylistCommand(
    interaction: ChatInputCommandInteraction,
    guildId: string,
    member: GuildMember,
    actorName: string,
  ): Promise<void> {
    const sub = interaction.options.getSubcommand();
    const player = this.players.getOrCreate(guildId);

    const target = this.db.getDefaultPlaylist(guildId);
    if (sub === 'view') {
      const page = interaction.options.getInteger('page') ?? 1;
      const settings = this.db.getGuildSettings(guildId);
      const tracks = this.db.listDefaultPlaylistTracks(guildId).map((t) => {
        const st = this.cache.getTrackCacheStatus(t.trackKey);
        return { ...t, cacheState: st.state, cacheProgress: st.progress };
      });
      await interaction.reply(
        toEphemeralV2(buildDefaultPlaylistViewPayload(tracks, settings, page, target.name)),
      );
      return;
    }

    const permErr = this.checkControlPermission(member, guildId);
    if (permErr) {
      await this.actionLogs.replyNotice(interaction, permErr, 'warning');
      return;
    }

    if (sub === 'add') {
      const query = interaction.options.getString('query', true).trim();
      const importAll = interaction.options.getBoolean('import_all') ?? false;
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const settings = this.db.getGuildSettings(guildId);
      const { query: resolvedQuery, analysis } = await this.ytdlp.prepareQuery(query);
      const modeErr = validateQueryForMode(analysis, settings.playbackSourceMode);
      if (modeErr) {
        await this.actionLogs.replyNotice(interaction, `⚠️ ${modeErr}`, 'warning');
        return;
      }
      if (analysis.isPlaylist) {
        const playlist = await this.ytdlp.inspectPlaylist(resolvedQuery);
        if (playlist.entries.length === 0) {
          await this.actionLogs.replyNotice(interaction, '❌ 此合輯連結中找不到任何可播放的曲目。', 'error');
          return;
        }
        if (!importAll) {
          const session = this.playlistStore.create({
            guildId,
            userId: interaction.user.id,
            userName: actorName,
            voiceChannelId: member.voice.channel?.id ?? '',
            playlist,
            target: 'default_playlist',
            defaultPlaylistId: target.id,
            headerNotice: `匯入目標：${escapeMarkdown(target.name)}`,
          });
          await interaction.editReply(buildPlaylistPickerPayload(session, 0));
          return;
        }

        const now = Date.now();
        const { added, skippedDuplicates, rejectedLimit } = this.db.addDefaultPlaylistTracks(
          guildId,
          playlist.entries.map((e) => ({
            trackKey: e.trackKey,
            title: e.title,
            author: e.author,
            url: e.url,
            durationSec: e.durationSec,
            thumbnail: e.thumbnail,
            source: playlist.source,
            addedById: interaction.user.id,
            addedByName: actorName,
            addedAt: now,
          })),
          target.id,
        );
        player.onDefaultPlaylistChanged(target.id);
        this.panelManager.scheduleRefresh(guildId, 200);

        const extras: string[] = [];
        if (skippedDuplicates > 0) extras.push(`略過 ${skippedDuplicates} 首重複`);
        if (rejectedLimit > 0) extras.push(`超出上限略過 ${rejectedLimit} 首`);
        const extraText = extras.length > 0 ? `（${extras.join('，')}）` : '';
        const msg = `✅ 已從「${truncate(playlist.title, 45)}」匯入 **${added.length}** 首曲目至預設播放清單「${escapeMarkdown(target.name)}」${extraText}`;
        await this.actionLogs.log({
          guildId,
          actorId: interaction.user.id,
          actorName,
          source: 'discord',
          action: '匯入預設播放清單',
          details: msg,
        });
        await this.actionLogs.replyNotice(interaction, msg, added.length > 0 ? 'success' : 'warning');
        return;
      }

      const track = await this.ytdlp.resolveSingleTrack(
        resolvedQuery,
        {
          id: interaction.user.id,
          name: actorName,
        },
        { sourceMode: settings.playbackSourceMode },
      );
      const { added, skippedDuplicates, rejectedLimit } = this.db.addDefaultPlaylistTracks(guildId, [
        {
          trackKey: track.trackKey,
          title: track.title,
          author: track.author,
          url: track.url,
          durationSec: track.durationSec,
          thumbnail: track.thumbnail,
          source: track.source,
          addedById: interaction.user.id,
          addedByName: actorName,
          addedAt: Date.now(),
        },
      ], target.id);

      if (added.length === 0) {
        const reason = skippedDuplicates > 0 ? '此曲目已存在於預設播放清單中。' : '預設播放清單已達 500 首上限。';
        await this.actionLogs.replyNotice(interaction, `⚠️ ${reason}`, 'warning');
        return;
      }

      player.onDefaultPlaylistChanged(target.id);
      this.panelManager.scheduleRefresh(guildId, 200);

      const msg = `✅ 已將 **${truncate(track.title, 70)}** \`[${formatDuration(track.durationSec)}]\` 加入預設播放清單「${escapeMarkdown(target.name)}」。`;
      await this.actionLogs.log({
        guildId,
        actorId: interaction.user.id,
        actorName,
        source: 'discord',
        action: '新增預設播放清單曲目',
        details: `${track.title} (${formatDuration(track.durationSec)})`,
      });
      await this.actionLogs.replyNotice(interaction, msg, 'success');
      return;
    }

    if (sub === 'remove') {
      const index = interaction.options.getInteger('index', true) - 1;
      const removed = this.db.removeDefaultPlaylistTrackByIndex(guildId, index);
      if (!removed) {
        await this.actionLogs.replyNotice(interaction, '⚠️ 找不到該序號的預設清單曲目。', 'warning');
        return;
      }
      player.onDefaultPlaylistChanged();
      this.panelManager.scheduleRefresh(guildId, 200);
      const msg = `🗑️ 已從「${escapeMarkdown(target.name)}」移除第 ${index + 1} 首：**${truncate(removed.title, 60)}**`;
      await this.actionLogs.log({
        guildId,
        actorId: interaction.user.id,
        actorName,
        source: 'discord',
        action: '移除預設播放清單曲目',
        details: msg,
      });
      await this.actionLogs.replyFeedback(interaction, guildId, msg);
      return;
    }

    if (sub === 'clear') {
      const count = this.db.clearDefaultPlaylist(guildId);
      player.onDefaultPlaylistChanged();
      this.panelManager.scheduleRefresh(guildId, 200);
      const msg = `🗑️ 已清空預設播放清單「${escapeMarkdown(target.name)}」（共移除 ${count} 首曲目）。`;
      await this.actionLogs.log({
        guildId,
        actorId: interaction.user.id,
        actorName,
        source: 'discord',
        action: '清空預設播放清單',
        details: msg,
      });
      await this.actionLogs.replyFeedback(interaction, guildId, msg);
      return;
    }

    if (sub === 'config') {
      const enabled = interaction.options.getBoolean('enabled');
      const mode = interaction.options.getString('mode') as DefaultPlaylistMode | null;
      const interrupt = interaction.options.getBoolean('interrupt_on_request');
      const patch: Record<string, unknown> = {};
      if (enabled !== null) patch.defaultPlaylistEnabled = enabled;
      if (mode !== null) patch.defaultPlaylistMode = mode;
      if (interrupt !== null) patch.defaultPlaylistInterruptOnRequest = interrupt;

      if (Object.keys(patch).length === 0) {
        const s = this.db.getGuildSettings(guildId);
        const tracks = this.db.listDefaultPlaylistTracks(guildId);
        await interaction.reply(
          toEphemeralV2(buildDefaultPlaylistViewPayload(tracks, s, 1, target.name)),
        );
        return;
      }

      const updated = this.db.updateGuildSettings(guildId, patch);
      player.onSettingsChanged(false);
      this.panelManager.scheduleRefresh(guildId, 200);

      const summary = `預設清單：${updated.defaultPlaylistEnabled ? '開啟' : '關閉'}｜順序：${updated.defaultPlaylistMode === 'sequential' ? '依序循環' : '隨機播放'}｜新點歌：${updated.defaultPlaylistInterruptOnRequest ? '立即插播' : '等本首播完'}`;
      await this.actionLogs.log({
        guildId,
        actorId: interaction.user.id,
        actorName,
        source: 'discord',
        action: '更新預設播放清單設定',
        details: summary,
      });
      await this.actionLogs.replyNotice(interaction, `✅ 已更新預設播放清單設定！\n${summary}`, 'success');
      return;
    }

    if (sub === 'play') {
      if (!player.getVoiceChannelId()) {
        await this.ensureUserVoiceAndJoin(member, guildId);
      } else {
        const sameVcErr = this.checkSameVoiceChannel(member, guildId);
        if (sameVcErr) {
          await this.actionLogs.replyNotice(interaction, sameVcErr, 'warning');
          return;
        }
      }
      const res = player.startDefaultPlaylist();
      const msgMap: Record<typeof res, string> = {
        started: '📻 已開始播放預設播放清單！',
        already_playing_default: '📻 目前已經正在播放預設播放清單。',
        already_playing_user: '🎵 目前正在播放使用者點的歌曲，播完後會自動接續預設播放清單。',
        empty: '⚠️ 預設播放清單目前是空的，請先使用 `/default-playlist add` 新增曲目。',
        disabled: '⚠️ 本伺服器已停用預設播放清單，請先使用 `/default-playlist config enabled:true` 開啟。',
        not_connected: '⚠️ 機器人尚未加入語音頻道。',
        no_humans: '⚠️ 語音頻道內目前沒有成員。',
      };
      if (res === 'started') {
        await this.actionLogs.log({
          guildId,
          actorId: interaction.user.id,
          actorName,
          source: 'discord',
          action: '播放預設播放清單',
          details: '從 Discord 啟動預設播放清單播放',
        });
      }
      await this.actionLogs.replyFeedback(interaction, guildId, msgMap[res]);
    }
  }

  private async handleSettingsCommand(
    interaction: ChatInputCommandInteraction,
    guildId: string,
    actorName: string,
  ): Promise<void> {
    const sub = interaction.options.getSubcommand();
    const player = this.players.getOrCreate(guildId);

    if (sub === 'view') {
      const s = this.db.getGuildSettings(guildId);
      const g = this.db.getGlobalSettings();
      await interaction.reply(toEphemeralV2(buildSettingsViewPayload(s, g)));
      return;
    }

    if (sub === 'playback') {
      const patch: Record<string, unknown> = {};
      const norm = interaction.options.getBoolean('normalize_volume');
      const lufs = interaction.options.getNumber('normalize_target_lufs');
      const defVol = interaction.options.getInteger('default_volume');
      const emptySec = interaction.options.getInteger('empty_timeout_sec');
      const autoResume = interaction.options.getBoolean('auto_resume');
      const djRole = interaction.options.getRole('dj_role');
      const clearDj = interaction.options.getBoolean('clear_dj_role');
      const requireSameVc = interaction.options.getBoolean('require_same_voice_channel');
      const sourceMode = interaction.options.getString('source_mode') as PlaybackSourceMode | null;

      if (norm !== null) patch.normalizeVolume = norm;
      if (lufs !== null) patch.normalizeTargetLufs = lufs;
      if (defVol !== null) patch.defaultVolume = defVol;
      if (emptySec !== null) patch.emptyChannelTimeoutSec = emptySec;
      if (autoResume !== null) patch.autoResumeOnRejoin = autoResume;
      if (djRole) patch.djRoleId = djRole.id;
      if (clearDj) patch.djRoleId = null;
      if (requireSameVc !== null) patch.requireSameVoiceChannel = requireSameVc;
      if (sourceMode !== null) patch.playbackSourceMode = sourceMode;

      this.db.updateGuildSettings(guildId, patch);
      const normChanged = norm !== null || lufs !== null;
      player.onSettingsChanged(normChanged);
      this.panelManager.scheduleRefresh(guildId, 200);

      await this.actionLogs.log({
        guildId,
        actorId: interaction.user.id,
        actorName,
        source: 'discord',
        action: '更新播放設定',
        details: JSON.stringify(patch),
      });
      await this.actionLogs.replyNotice(interaction, `✅ 已更新播放設定！${normChanged ? '（標準化音量設定已套用至音訊管線）' : ''}`, 'success');
      return;
    }

    if (sub === 'fade') {
      const patch: Record<string, unknown> = {};
      const pauseFadeEnabled = interaction.options.getBoolean('pause_fade_enabled');
      const pauseFadeSec = interaction.options.getNumber('pause_fade_sec');
      const trackFadeEnabled = interaction.options.getBoolean('track_fade_enabled');
      const trackFadeMode = interaction.options.getString('track_fade_mode') as TrackFadeMode | null;
      const trackFadeSec = interaction.options.getNumber('track_fade_sec');

      if (pauseFadeEnabled !== null) patch.pauseFadeEnabled = pauseFadeEnabled;
      if (pauseFadeSec !== null) patch.pauseFadeSec = pauseFadeSec;
      if (trackFadeEnabled !== null) patch.trackFadeEnabled = trackFadeEnabled;
      if (trackFadeMode !== null) patch.trackFadeMode = trackFadeMode;
      if (trackFadeSec !== null) patch.trackFadeSec = trackFadeSec;

      if (Object.keys(patch).length === 0) {
        const s = this.db.getGuildSettings(guildId);
        const g = this.db.getGlobalSettings();
        await interaction.reply(toEphemeralV2(buildSettingsViewPayload(s, g)));
        return;
      }

      const updated = this.db.updateGuildSettings(guildId, patch);
      player.onSettingsChanged(false);
      this.panelManager.scheduleRefresh(guildId, 200);

      const modeLabel = updated.trackFadeMode === 'crossfade' ? '重疊 Crossfade' : '依序淡出再淡入';
      const summary = [
        `暫停／繼續淡出淡入：${updated.pauseFadeEnabled ? `開啟 (${updated.pauseFadeSec} 秒)` : '關閉'}`,
        `接歌淡出淡入：${updated.trackFadeEnabled ? `開啟 (${modeLabel} • ${updated.trackFadeSec} 秒)` : '關閉'}`,
      ].join('｜');

      await this.actionLogs.log({
        guildId,
        actorId: interaction.user.id,
        actorName,
        source: 'discord',
        action: '更新淡出淡入設定',
        details: summary,
      });
      await this.actionLogs.replyNotice(interaction, `✅ 已更新淡出淡入設定！\n${summary}`, 'success');
      return;
    }

    if (sub === 'channels') {
      const patch: Record<string, unknown> = {};
      const replyMode = interaction.options.getString('reply_mode') as ActionReplyMode | null;
      const deleteSec = interaction.options.getInteger('reply_delete_sec');
      const ephemeralAutoDelete = interaction.options.getBoolean('ephemeral_auto_delete');
      const ephemeralDeleteSec = interaction.options.getInteger('ephemeral_delete_sec');
      const logChannel = interaction.options.getChannel('log_channel');
      const logEnabled = interaction.options.getBoolean('log_enabled');
      const directReq = interaction.options.getBoolean('control_direct_request');
      const removeReactions = interaction.options.getBoolean('control_remove_reactions');

      if (replyMode !== null) patch.actionReplyMode = replyMode;
      if (deleteSec !== null) patch.actionReplyDeleteSec = deleteSec;
      if (ephemeralAutoDelete !== null) patch.ephemeralAutoDeleteEnabled = ephemeralAutoDelete;
      if (ephemeralDeleteSec !== null) patch.ephemeralDeleteSec = ephemeralDeleteSec;
      if (logChannel) patch.logChannelId = logChannel.id;
      if (logEnabled !== null) patch.logEnabled = logEnabled;
      if (directReq !== null) patch.controlChannelDirectRequest = directReq;
      if (removeReactions !== null) patch.controlPanelRemoveReactions = removeReactions;

      this.db.updateGuildSettings(guildId, patch);
      this.panelManager.scheduleRefresh(guildId, 200);

      await this.actionLogs.log({
        guildId,
        actorId: interaction.user.id,
        actorName,
        source: 'discord',
        action: '更新頻道與紀錄設定',
        details: JSON.stringify(patch),
      });
      await this.actionLogs.replyNotice(interaction, '✅ 已更新頻道與操作紀錄設定！', 'success');
      return;
    }

    if (sub === 'rpc') {
      const voiceStatus = interaction.options.getBoolean('voice_status_enabled');
      const voiceTpl = interaction.options.getString('voice_status_template');
      const botPresence = interaction.options.getBoolean('bot_presence_enabled');

      const guildPatch: Record<string, unknown> = {};
      if (voiceStatus !== null) guildPatch.voiceStatusEnabled = voiceStatus;
      if (voiceTpl !== null) guildPatch.voiceStatusTemplate = voiceTpl;
      if (Object.keys(guildPatch).length > 0) {
        this.db.updateGuildSettings(guildId, guildPatch);
      }
      if (botPresence !== null) {
        this.db.updateGlobalSettings({ rpcPresenceEnabled: botPresence });
      }
      this.presenceManager.refreshAll();

      await this.actionLogs.log({
        guildId,
        actorId: interaction.user.id,
        actorName,
        source: 'discord',
        action: '更新 RPC 顯示設定',
        details: JSON.stringify({ ...guildPatch, botPresence }),
      });
      await this.actionLogs.replyNotice(interaction, '✅ 已更新 RPC 播放狀態顯示設定！', 'success');
      return;
    }

    if (sub === 'web') {
      const role = interaction.options.getRole('web_access_role');
      const clearRole = interaction.options.getBoolean('clear_web_access_role');
      const ttlMinutes = interaction.options.getInteger('ttl_minutes');

      const patch: Record<string, unknown> = {};
      if (role) patch.webAccessRoleId = role.id;
      if (clearRole) patch.webAccessRoleId = null;
      if (ttlMinutes !== null) patch.webAccessTtlMin = ttlMinutes;

      if (Object.keys(patch).length === 0) {
        const s = this.db.getGuildSettings(guildId);
        const g = this.db.getGlobalSettings();
        await interaction.reply(toEphemeralV2(buildSettingsViewPayload(s, g)));
        return;
      }

      const updated = this.db.updateGuildSettings(guildId, patch);
      const summary = `限時網頁存取身分組：${updated.webAccessRoleId ? `<@&${updated.webAccessRoleId}>` : '僅限管理員'}｜有效時間：${updated.webAccessTtlMin} 分鐘`;
      await this.actionLogs.log({
        guildId,
        actorId: interaction.user.id,
        actorName,
        source: 'discord',
        action: '更新限時網頁存取設定',
        details: summary,
      });
      await this.actionLogs.replyNotice(interaction, `✅ 已更新限時網頁存取設定！\n${summary}`, 'success');
    }
  }

  private async handleSpotifyCommand(
    interaction: ChatInputCommandInteraction,
    guildId: string,
    member: GuildMember,
    _actorName: string,
  ): Promise<void> {
    const sub = interaction.options.getSubcommand();
    const settings = this.db.getGuildSettings(guildId);

    if (sub === 'status') {
      const status = this.spotifyEngine?.getStatus() ?? null;
      const isManager = member.permissions.has(PermissionFlagsBits.ManageGuild);
      if (!status) {
        await this.actionLogs.replyNotice(interaction, 'ℹ️ Spotify 原生下載模組尚未初始化。', 'idle');
        return;
      }

      const stateLabels: Record<typeof status.state, string> = {
        disabled: '已停用',
        starting: '初始化中...',
        awaiting_auth: '等待 Spotify Premium OAuth 授權',
        ready: '已就緒（無搶占內部下載模式）',
        error: '錯誤',
      };

      const lines = [
        `### 🟢 Spotify 原生下載引擎狀態`,
        `**本伺服器音源模式**：\`${settings.playbackSourceMode}\``,
        `**引擎狀態**：${stateLabels[status.state]}`,
        `**下載音質**：${status.bitrate} kbps（下載至 \`data/spotify-cache\` 後由內部播放器統一播放，不搶占帳號播放狀態）`,
        status.accountUsername ? `**已授權帳號**：\`${status.accountUsername}\`` : null,
        `**背景下載佇列**：下載中 ${status.activeDownloads} / 排隊 ${status.pendingDownloads}`,
        status.lastError ? `**錯誤訊息**：${status.lastError}` : null,
      ].filter(Boolean);

      if (status.state === 'awaiting_auth') {
        if (isManager) {
          lines.push('👉 請前往網頁控制台「全域設定」點擊 Spotify OAuth 授權連結並貼回導向網址完成登入。');
        } else {
          lines.push('⚠️ 需由具備管理員權限的使用者於網頁「全域設定」完成 Spotify Premium OAuth 授權。');
        }
      }

      await this.actionLogs.replyNotice(
        interaction,
        lines.join('\n'),
        status.state === 'ready' ? 'success' : status.state === 'error' ? 'error' : 'warning',
      );
    }
  }
}
