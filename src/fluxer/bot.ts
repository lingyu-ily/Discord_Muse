import crypto from 'node:crypto';
import {
  ChannelType,
  Client,
  Events,
  PermissionFlags,
  StageChannel,
  VoiceChannel,
  type Guild,
  type GuildMember,
  type Message,
  type MessageReactionPayload,
} from '@fluxerjs/core';
import { getVoiceManager, type VoiceManager } from '@fluxerjs/voice';
import type { BinaryManager } from '../audio/binaryManager.js';
import type { CacheManager } from '../audio/cacheManager.js';
import { FluxerVoiceTransport } from '../audio/fluxerVoiceTransport.js';
import { installLiveKitStereoSignalingProxy } from '../audio/livekitStereoProxy.js';
import type { PlayerManager } from '../audio/playerManager.js';
import { validateQueryForMode, type YtDlpService } from '../audio/ytdlp.js';
import type { AppConfig } from '../config.js';
import type { AppDatabase } from '../db/repositories.js';
import { schedulePairedDelete, type DeletableMessage } from '../discord/bot.js';
import type {
  PlatformBotAdapter,
  PlatformGuildSummary,
  PlatformStatusInfo,
} from '../platform/botRegistry.js';
import { isFluxerGuildId, parseInternalGuildId, toInternalGuildId } from '../platform/guildKey.js';
import type { ActionLogService } from '../services/actionLogService.js';
import type {
  ActionLogEntry,
  DefaultPlaylistMode,
  LoopMode,
  PlaybackSourceMode,
  PlaylistEntry,
  PlaylistInspection,
  Track,
} from '../types/music.js';
import { formatBytes, formatDuration, parseTimeToSeconds, truncate } from '../utils/format.js';
import { normalizePublicUrl, signMagicAccessToken } from '../web/auth.js';
import { parseFluxerCommand, parsePickerSelection } from './commandParser.js';
import type { FluxerControlPanelManager } from './panelManager.js';
import { isFluxerPanelReaction, type FluxerPanelReaction } from './panelRenderer.js';
import type { FluxerPresenceManager } from './presenceManager.js';
import {
  buildFluxerActionLogEmbed,
  buildFluxerCacheEmbed,
  buildFluxerDefaultPlaylistEmbed,
  buildFluxerHelpEmbed,
  buildFluxerNoticeEmbed,
  buildFluxerNowPlayingEmbed,
  buildFluxerPlaylistPickerEmbed,
  buildFluxerQueueEmbed,
  buildFluxerSearchPickerEmbed,
  buildFluxerSettingsEmbed,
} from './views.js';

type SendableChannel = {
  id: string;
  send: (options: unknown) => Promise<Message>;
};

type PendingPickerSession =
  | {
      kind: 'search';
      internalGuildId: string;
      rawGuildId: string;
      channelId: string;
      userId: string;
      userName: string;
      voiceChannelId: string;
      entries: PlaylistEntry[];
      source: 'youtube' | 'spotify';
      promptMessage: Message;
      sourceMessage?: Message;
      isControlChannel: boolean;
      timeout: ReturnType<typeof setTimeout>;
    }
  | {
      kind: 'playlist';
      internalGuildId: string;
      rawGuildId: string;
      channelId: string;
      userId: string;
      userName: string;
      voiceChannelId: string;
      playlist: PlaylistInspection;
      promptMessage: Message;
      sourceMessage?: Message;
      isControlChannel: boolean;
      timeout: ReturnType<typeof setTimeout>;
    };

function playlistEntriesToTracks(
  entries: PlaylistEntry[],
  requester: { id: string; name: string },
  source: string,
): Track[] {
  const now = Date.now();
  return entries.map((e) => ({
    id: crypto.randomUUID(),
    trackKey: e.trackKey,
    title: e.title,
    author: e.author,
    url: e.url,
    durationSec: e.durationSec,
    thumbnail: e.thumbnail,
    source,
    requesterId: requester.id,
    requesterName: requester.name,
    addedAt: now,
    cacheState: 'idle',
    cacheProgress: 0,
  }));
}

export class FluxerBot {
  public client: Client | null = null;
  private voiceManager: VoiceManager | null = null;
  private ready = false;
  private readonly pendingPickers = new Map<string, PendingPickerSession>();

  constructor(
    private readonly config: AppConfig,
    private readonly db: AppDatabase,
    private readonly players: PlayerManager,
    private readonly cache: CacheManager,
    private readonly ytdlp: YtDlpService,
    private readonly binaries: BinaryManager,
    private readonly actionLogs: ActionLogService,
    private readonly panelManager: FluxerControlPanelManager,
    private readonly presenceManager: FluxerPresenceManager,
  ) {
    this.attachPlayerSystemLogs();
  }

  private attachPlayerSystemLogs(): void {
    this.players.on(
      'emptyPaused',
      ({ guildId, emptyLeaveAt }: { guildId: string; emptyLeaveAt: number | null }) => {
        if (!isFluxerGuildId(guildId)) return;
        const sec = emptyLeaveAt ? Math.max(1, Math.round((emptyLeaveAt - Date.now()) / 1000)) : 0;
        void this.actionLogs.log({
          guildId,
          actorId: 'system',
          actorName: 'Discord Muse (Fluxer)',
          source: 'system',
          action: '頻道無人自動暫停',
          details:
            sec > 0
              ? `語音頻道已無成員，暫停播放並開始倒數 ${sec} 秒後退出。`
              : '語音頻道已無成員，已暫停播放。',
        });
      },
    );

    this.players.on('emptyResumed', ({ guildId }: { guildId: string }) => {
      if (!isFluxerGuildId(guildId)) return;
      void this.actionLogs.log({
        guildId,
        actorId: 'system',
        actorName: 'Discord Muse (Fluxer)',
        source: 'system',
        action: '成員回歸自動續播',
        details: '偵測到成員回到語音頻道，已取消退房倒數並恢復播放。',
      });
    });

    this.players.on('emptyLeaveTimeout', ({ guildId }: { guildId: string }) => {
      if (!isFluxerGuildId(guildId)) return;
      void this.actionLogs.log({
        guildId,
        actorId: 'system',
        actorName: 'Discord Muse (Fluxer)',
        source: 'system',
        action: '無人逾時自動離開',
        details: '語音頻道無人時間已達上限，已自動退出語音頻道（佇列已保留）。',
      });
    });

    this.players.on(
      'trackError',
      ({ guildId, track, error }: { guildId: string; track: { title: string }; error: string }) => {
        if (!isFluxerGuildId(guildId)) return;
        void this.actionLogs.log({
          guildId,
          actorId: 'system',
          actorName: 'Discord Muse (Fluxer)',
          source: 'system',
          action: '曲目播放錯誤',
          details: `跳過「${track.title}」：${error}`,
        });
      },
    );

    this.players.on(
      'defaultPlaylistErrorLimit',
      ({ guildId, errorCount }: { guildId: string; errorCount: number }) => {
        if (!isFluxerGuildId(guildId)) return;
        void this.actionLogs.log({
          guildId,
          actorId: 'system',
          actorName: 'Discord Muse (Fluxer)',
          source: 'system',
          action: '預設播放清單自動暫停',
          details: `連續 ${errorCount} 首預設清單曲目無法播放，已自動停止補播以避免無限重試。`,
        });
      },
    );
  }

  isEnabled(): boolean {
    return Boolean(this.config.fluxerToken);
  }

  isReady(): boolean {
    return this.ready && Boolean(this.client?.user);
  }

  getPrefix(): string {
    return this.config.fluxerPrefix || '!';
  }

  getStatus(): PlatformStatusInfo {
    const user = this.client?.user;
    return {
      platform: 'fluxer',
      enabled: this.isEnabled(),
      ready: this.isReady(),
      tag: user
        ? user.discriminator && user.discriminator !== '0'
          ? `${user.username}#${user.discriminator}`
          : user.username
        : null,
      avatarUrl: user?.displayAvatarURL?.() ?? null,
      guildCount: this.isReady() ? this.client!.guilds.size : 0,
    };
  }

  async start(): Promise<void> {
    if (!this.isEnabled()) {
      console.log('[Fluxer] 未設定 FLUXER_TOKEN，略過 Fluxer 機器人啟動。');
      return;
    }

    if (this.config.fluxerStereoProxy) {
      installLiveKitStereoSignalingProxy();
    }

    const client = await this.createClient();
    this.client = client;
    // Attach VoiceManager before login so VoiceStatesSync populates voice occupancy
    this.voiceManager = getVoiceManager(client);
    this.panelManager.attachClient(client, this.getPrefix());
    this.presenceManager.attachClient(client, this.getPrefix());
    this.registerEventHandlers(client);

    await client.login(this.config.fluxerToken);
  }

  async stop(): Promise<void> {
    this.ready = false;
    for (const session of this.pendingPickers.values()) {
      clearTimeout(session.timeout);
    }
    this.pendingPickers.clear();
    this.panelManager.detachClient();
    this.presenceManager.detachClient();

    if (this.client) {
      const c = this.client;
      this.client = null;
      this.voiceManager = null;
      await c.destroy().catch(() => undefined);
    }
  }

  private async createClient(): Promise<Client> {
    const instanceUrl = this.config.fluxerInstanceUrl;
    if (!instanceUrl) {
      return new Client({ waitForGuilds: true });
    }
    try {
      const client = await Client.fromDiscovery(instanceUrl, { waitForGuilds: true });
      console.log(
        `[Fluxer] 已透過自動探索連線至自架實例：${client.instance.endpoints.api_public}`,
      );
      return client;
    } catch (err) {
      console.warn(
        `[Fluxer] 自架實例自動探索失敗 (${(err as Error).message})，改以直接 REST 位址嘗試連線：${instanceUrl}`,
      );
      return new Client({
        waitForGuilds: true,
        rest: { api: instanceUrl },
      });
    }
  }

  private registerEventHandlers(client: Client): void {
    client.once(Events.Ready, () => {
      this.ready = true;
      const tag = client.user?.username ?? 'FluxerBot';
      console.log(
        `[Fluxer] 已登入為 ${tag}（服務 ${client.guilds.size} 個伺服器，前綴：${this.getPrefix()}）`,
      );
      this.presenceManager.refreshAll();
      for (const guild of client.guilds.values()) {
        const internalGuildId = toInternalGuildId('fluxer', guild.id);
        const s = this.db.getGuildSettings(internalGuildId);
        if (s.controlChannelId) {
          this.panelManager.scheduleRefresh(internalGuildId, 1200);
        }
      }
    });

    client.on(Events.Error, (err) => {
      console.error('[Fluxer] Gateway 錯誤:', err.message);
    });

    client.on(Events.VoiceStateUpdate, (data) => {
      this.handleVoiceStateEvent(data.guild_id ?? null, data.user_id, data.channel_id ?? null);
    });

    client.on(Events.VoiceStatesSync, (data) => {
      const guildId = (data as { guild_id?: string }).guild_id;
      if (guildId) {
        this.syncGuildVoiceOccupancy(guildId);
      } else {
        for (const guild of client.guilds.values()) {
          this.syncGuildVoiceOccupancy(guild.id);
        }
      }
    });

    client.on(Events.MessageCreate, (message) => {
      void this.handleMessageCreate(message);
    });

    client.on(Events.MessageReactionAdd, (payload) => {
      void this.handleMessageReactionAdd(payload);
    });
  }

  // ==================== Voice State Tracking ====================

  private countHumansInChannel(rawGuildId: string, channelId: string): number {
    if (!this.voiceManager || !this.client) return 0;
    const participants = this.voiceManager.listParticipantsInChannel(rawGuildId, channelId);
    const botId = this.client.user?.id;
    const guild = this.client.guilds.get(rawGuildId);

    let count = 0;
    for (const userId of participants) {
      if (botId && userId === botId) continue;
      const member = guild?.members.get(userId);
      const user = member?.user ?? this.client.users.get(userId);
      if (user?.bot) continue;
      count++;
    }
    return count;
  }

  private handleVoiceStateEvent(
    rawGuildId: string | null,
    userId: string,
    newChannelId: string | null,
  ): void {
    if (!rawGuildId || !this.client) return;
    const internalGuildId = toInternalGuildId('fluxer', rawGuildId);
    const player = this.players.get(internalGuildId);
    if (!player) return;

    const botId = this.client.user?.id;
    const botChannelId = player.getVoiceChannelId();

    if (botId && userId === botId) {
      if (!newChannelId) {
        player.handleExternalDisconnect();
        return;
      }
      const ch = this.client.channels.get(newChannelId);
      const chName = ch && 'name' in ch && typeof ch.name === 'string' ? ch.name : undefined;
      player.updateVoiceChannelMembers(this.countHumansInChannel(rawGuildId, newChannelId), chName);
      return;
    }

    if (!botChannelId) return;
    this.syncGuildVoiceOccupancy(rawGuildId);
  }

  private syncGuildVoiceOccupancy(rawGuildId: string): void {
    if (!this.client) return;
    const internalGuildId = toInternalGuildId('fluxer', rawGuildId);
    const player = this.players.get(internalGuildId);
    if (!player) return;
    const botChannelId = player.getVoiceChannelId();
    if (!botChannelId) return;

    const ch = this.client.channels.get(botChannelId);
    const chName = ch && 'name' in ch && typeof ch.name === 'string' ? ch.name : undefined;
    player.updateVoiceChannelMembers(this.countHumansInChannel(rawGuildId, botChannelId), chName);
  }

  // ==================== Platform Adapter & Web Helpers ====================

  listGuildSummaries(): PlatformGuildSummary[] {
    if (!this.isReady() || !this.client) return [];

    return [...this.client.guilds.values()].map((guild) => {
      const internalGuildId = toInternalGuildId('fluxer', guild.id);
      const snap = this.players.getOrCreate(internalGuildId).getSnapshot();

      const textChannels = [...guild.channels.values()]
        .filter(
          (c) =>
            c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement,
        )
        .map((c) => ({ id: c.id, name: c.name ?? c.id }));

      const voiceChannels = [...guild.channels.values()]
        .filter(
          (c) =>
            c.type === ChannelType.GuildVoice || c.type === ChannelType.GuildStageVoice,
        )
        .map((c) => ({
          id: c.id,
          name: c.name ?? c.id,
          memberCount: this.countHumansInChannel(guild.id, c.id),
        }));

      const roles = [...guild.roles.values()]
        .filter((r) => r.id !== guild.id)
        .sort((a, b) => b.position - a.position)
        .map((r) => ({ id: r.id, name: r.name }));

      return {
        id: internalGuildId,
        platform: 'fluxer',
        rawGuildId: guild.id,
        name: guild.name,
        iconUrl: guild.iconURL({ size: 128 }),
        memberCount: guild.memberCount ?? 0,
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

  async joinVoiceChannelById(
    internalGuildId: string,
    voiceChannelId: string,
  ): Promise<{ channelName: string }> {
    if (!this.client || !this.voiceManager) {
      throw new Error('Fluxer 機器人尚未連線。');
    }
    const { rawGuildId } = parseInternalGuildId(internalGuildId);
    const guild = this.client.guilds.get(rawGuildId);
    if (!guild) {
      throw new Error('找不到指定的 Fluxer 伺服器。');
    }

    const channel = await this.client.channels.resolve(voiceChannelId);
    const isVoice =
      channel instanceof VoiceChannel ||
      channel instanceof StageChannel ||
      channel.type === ChannelType.GuildVoice ||
      channel.type === ChannelType.GuildStageVoice;

    if (!isVoice) {
      throw new Error('指定的頻道不是語音頻道。');
    }

    const isStage = channel instanceof StageChannel || channel.type === ChannelType.GuildStageVoice;
    const channelName =
      'name' in channel && typeof channel.name === 'string' && channel.name
        ? channel.name
        : voiceChannelId;
    const humanCount = this.countHumansInChannel(rawGuildId, channel.id);
    const voiceManager = this.voiceManager;
    const player = this.players.getOrCreate(internalGuildId);

    await player.join({
      platform: 'fluxer',
      channelId: channel.id,
      channelName,
      humanCount,
      createTransport: () =>
        new FluxerVoiceTransport({
          guildId: internalGuildId,
          channelId: channel.id,
          channelName,
          voiceManager,
          channel: channel as VoiceChannel,
          isStageChannel: isStage,
          binaries: this.binaries,
          audioBitrateKbps: this.config.fluxerAudioBitrateKbps,
        }),
    });

    return { channelName };
  }

  async sendLogMessage(
    _internalGuildId: string,
    channelId: string,
    entry: ActionLogEntry,
  ): Promise<void> {
    if (!this.client) return;
    try {
      const ch = await this.client.channels.resolve(channelId);
      if (!ch || !('send' in ch) || typeof ch.send !== 'function') return;
      const embed = buildFluxerActionLogEmbed(entry);
      await (ch as unknown as SendableChannel).send({ embeds: [embed] });
    } catch (err) {
      console.warn(
        `[FluxerBot] 無法傳送紀錄至頻道 ${channelId}:`,
        (err as Error).message,
      );
    }
  }

  asPlatformAdapter(): PlatformBotAdapter {
    return {
      platform: 'fluxer',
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

  // ==================== Permissions Helpers ====================

  private async resolveMember(guild: Guild, userId: string): Promise<GuildMember | null> {
    try {
      return await guild.members.resolve(userId);
    } catch {
      return null;
    }
  }

  private hasManageGuild(guild: Guild, member: GuildMember | null, userId: string): boolean {
    if (guild.ownerId === userId) return true;
    if (!member) return false;
    return (
      member.permissions.has(PermissionFlags.Administrator) ||
      member.permissions.has(PermissionFlags.ManageGuild)
    );
  }

  private checkControlPermission(
    guild: Guild,
    member: GuildMember | null,
    userId: string,
    internalGuildId: string,
  ): string | null {
    const settings = this.db.getGuildSettings(internalGuildId);
    if (!settings.djRoleId) return null;
    if (this.hasManageGuild(guild, member, userId)) return null;
    if (member?.roles.has(settings.djRoleId)) return null;
    return `⚠️ 本伺服器已設定 DJ 身分組限制（<@&${settings.djRoleId}>），你沒有執行此操作的權限。`;
  }

  private checkSameVoiceChannel(
    rawGuildId: string,
    userId: string,
    internalGuildId: string,
  ): string | null {
    const settings = this.db.getGuildSettings(internalGuildId);
    if (!settings.requireSameVoiceChannel) return null;
    const botVoiceChannelId = this.players.get(internalGuildId)?.getVoiceChannelId() ?? null;
    if (!botVoiceChannelId) return null;
    const userVoiceChannelId = this.voiceManager?.getVoiceChannelId(rawGuildId, userId) ?? null;
    if (userVoiceChannelId === botVoiceChannelId) return null;
    return `⚠️ 本伺服器已開啟「同語音頻道操作限制」，請先加入機器人所在的語音頻道（<#${botVoiceChannelId}>）再操作。`;
  }

  private checkPlaybackControlAccess(
    guild: Guild,
    member: GuildMember | null,
    userId: string,
    internalGuildId: string,
  ): string | null {
    return (
      this.checkControlPermission(guild, member, userId, internalGuildId) ??
      this.checkSameVoiceChannel(guild.id, userId, internalGuildId)
    );
  }

  private checkWebAccessPermission(
    guild: Guild,
    member: GuildMember | null,
    userId: string,
    internalGuildId: string,
  ): string | null {
    if (this.hasManageGuild(guild, member, userId)) return null;
    const settings = this.db.getGuildSettings(internalGuildId);
    if (settings.webAccessRoleId && member?.roles.has(settings.webAccessRoleId)) {
      return null;
    }
    if (settings.webAccessRoleId) {
      return `⚠️ 只有擁有 <@&${settings.webAccessRoleId}> 身分組或管理伺服器權限的成員才能取得限時網頁連結。`;
    }
    return '⚠️ 本伺服器尚未設定限時網頁存取身分組，目前僅限管理員取得限時網頁連結。';
  }

  private async ensureUserVoiceAndJoin(
    guild: Guild,
    userId: string,
    internalGuildId: string,
  ): Promise<string> {
    const voiceChannelId = this.voiceManager?.getVoiceChannelId(guild.id, userId) ?? null;
    if (!voiceChannelId) {
      throw new Error('請先加入一個語音頻道再操作音樂播放。');
    }
    const player = this.players.getOrCreate(internalGuildId);
    if (player.getVoiceChannelId()) {
      const sameVcErr = this.checkSameVoiceChannel(guild.id, userId, internalGuildId);
      if (sameVcErr) {
        throw new Error(sameVcErr.replace(/^⚠️\s*/, ''));
      }
    } else {
      await this.joinVoiceChannelById(internalGuildId, voiceChannelId);
    }
    return voiceChannelId;
  }

  // ==================== Messaging & Auto-Delete Helpers ====================

  private async resolveSendableChannel(channelId: string): Promise<SendableChannel | null> {
    if (!this.client) return null;
    try {
      const ch = await this.client.channels.resolve(channelId);
      if (ch && 'send' in ch && typeof ch.send === 'function') {
        return ch as unknown as SendableChannel;
      }
      return null;
    } catch {
      return null;
    }
  }

  private async sendFeedback(
    message: Message,
    internalGuildId: string,
    text: string,
    tone: 'info' | 'success' | 'warn' | 'error' = 'info',
    options: { forceVisible?: boolean; isControlChannel?: boolean } = {},
  ): Promise<void> {
    const settings = this.db.getGuildSettings(internalGuildId);
    const mode = options.forceVisible
      ? 'channel'
      : options.isControlChannel
        ? 'channel_autodelete'
        : settings.actionReplyMode;

    if (mode === 'silent' && !options.isControlChannel) {
      return;
    }

    const embed = buildFluxerNoticeEmbed(text, tone);
    const channel = await this.resolveSendableChannel(message.channelId);
    if (!channel) return;

    try {
      const sent = options.isControlChannel
        ? await channel.send({ embeds: [embed] })
        : await message.reply({ embeds: [embed] });

      const shouldAutoDelete =
        options.isControlChannel ||
        mode === 'channel_autodelete' ||
        mode === 'ephemeral';
      if (shouldAutoDelete) {
        const sec =
          mode === 'ephemeral'
            ? settings.ephemeralDeleteSec || settings.actionReplyDeleteSec || 10
            : settings.actionReplyDeleteSec || 10;
        const targets: Array<DeletableMessage | null | undefined> = options.isControlChannel
          ? [sent, message]
          : [sent];
        schedulePairedDelete(targets, Math.min(300, Math.max(3, sec)) * 1000);
      }
    } catch {
      if (options.isControlChannel) {
        await message.delete().catch(() => undefined);
      }
    }
  }

  // ==================== Message Router ====================

  private async handleMessageCreate(message: Message): Promise<void> {
    if (!this.client || message.author.bot || !message.guildId) return;

    const rawGuildId = message.guildId;
    const guild = this.client.guilds.get(rawGuildId);
    if (!guild) return;

    const internalGuildId = toInternalGuildId('fluxer', rawGuildId);
    const settings = this.db.getGuildSettings(internalGuildId);
    const isControlChannel = Boolean(
      settings.controlChannelId && message.channelId === settings.controlChannelId,
    );

    // 1. Check active Search / Playlist text picker for this user in this channel
    const pickerKey = `${message.channelId}:${message.author.id}`;
    const activePicker = this.pendingPickers.get(pickerKey);
    if (activePicker) {
      const handled = await this.tryHandlePickerReply(activePicker, pickerKey, message);
      if (handled) return;
    }

    // 2. Check prefix or @mention command
    const parsed = parseFluxerCommand(message.content, this.getPrefix(), this.client.user?.id);
    if (parsed) {
      await this.handleCommand(message, guild, internalGuildId, parsed, isControlChannel);
      return;
    }

    // 3. Control channel direct link / keyword request
    if (isControlChannel && settings.controlChannelDirectRequest) {
      await this.handleControlChannelDirectRequest(message, guild, internalGuildId);
    }
  }

  private registerPickerSession(key: string, session: PendingPickerSession): void {
    const existing = this.pendingPickers.get(key);
    if (existing) {
      clearTimeout(existing.timeout);
      existing.promptMessage.delete().catch(() => undefined);
      if (existing.isControlChannel && existing.sourceMessage) {
        existing.sourceMessage.delete().catch(() => undefined);
      }
    }
    this.pendingPickers.set(key, session);
  }

  private async tryHandlePickerReply(
    session: PendingPickerSession,
    pickerKey: string,
    replyMessage: Message,
  ): Promise<boolean> {
    const content = replyMessage.content.trim();
    if (!content) return false;

    const result =
      session.kind === 'search'
        ? parsePickerSelection(content, session.entries.length, {
            allowAll: false,
            allowOnly: false,
            allowMultiple: false,
          })
        : parsePickerSelection(content, session.playlist.entries.length, {
            allowAll: true,
            allowOnly: session.playlist.currentEntryIndex !== null,
            allowMultiple: true,
          });

    if (result.kind === 'invalid') {
      return false;
    }

    clearTimeout(session.timeout);
    this.pendingPickers.delete(pickerKey);

    const cleanupTargets: Array<DeletableMessage | null | undefined> = session.isControlChannel
      ? [session.promptMessage, session.sourceMessage, replyMessage]
      : [session.promptMessage];

    if (result.kind === 'cancel') {
      await this.sendFeedback(
        replyMessage,
        session.internalGuildId,
        '❎ 已取消選擇。',
        'info',
        { isControlChannel: session.isControlChannel },
      );
      for (const msg of cleanupTargets) {
        msg?.delete().catch(() => undefined);
      }
      return true;
    }

    try {
      const player = this.players.getOrCreate(session.internalGuildId);
      if (!player.getVoiceChannelId()) {
        await this.joinVoiceChannelById(session.internalGuildId, session.voiceChannelId);
      }

      let selectedEntries: PlaylistEntry[] = [];
      let sourceName = 'youtube';
      let actionLabel = '搜尋點歌';

      if (session.kind === 'search') {
        const idx = result.kind === 'indices' ? result.indices[0] : -1;
        const entry = session.entries[idx];
        if (entry) selectedEntries = [entry];
        sourceName = session.source;
      } else {
        sourceName = session.playlist.source;
        actionLabel = '合輯點歌';
        if (result.kind === 'all') {
          selectedEntries = session.playlist.entries;
        } else if (result.kind === 'only' && session.playlist.currentEntryIndex !== null) {
          const entry = session.playlist.entries[session.playlist.currentEntryIndex];
          if (entry) selectedEntries = [entry];
        } else if (result.kind === 'indices') {
          selectedEntries = result.indices
            .map((i) => session.playlist.entries[i])
            .filter((e): e is PlaylistEntry => Boolean(e));
        }
      }

      if (selectedEntries.length === 0) {
        await this.sendFeedback(
          replyMessage,
          session.internalGuildId,
          '⚠️ 沒有可加入的曲目。',
          'warn',
          { isControlChannel: session.isControlChannel },
        );
      } else {
        const tracks = playlistEntriesToTracks(
          selectedEntries,
          { id: session.userId, name: session.userName },
          sourceName,
        );
        const { added, rejectedCount } = player.enqueue(tracks);
        if (added.length > 0) {
          const summary =
            added.length === 1
              ? `已加入「${truncate(added[0].title, 65)}」(${formatDuration(added[0].durationSec)})`
              : `已批次加入 ${added.length} 首曲目${rejectedCount > 0 ? `（略過 ${rejectedCount} 首）` : ''}`;
          await this.actionLogs.log({
            guildId: session.internalGuildId,
            actorId: session.userId,
            actorName: session.userName,
            source: 'fluxer',
            action: actionLabel,
            details: summary,
          });
          await this.sendFeedback(
            replyMessage,
            session.internalGuildId,
            `✅ <@${session.userId}> ${summary}`,
            'success',
            { isControlChannel: session.isControlChannel },
          );
        } else {
          await this.sendFeedback(
            replyMessage,
            session.internalGuildId,
            '⚠️ 佇列已達上限，無法再加入曲目。',
            'warn',
            { isControlChannel: session.isControlChannel },
          );
        }
      }
    } catch (err) {
      await this.sendFeedback(
        replyMessage,
        session.internalGuildId,
        `❌ 加入曲目失敗：${(err as Error).message}`,
        'error',
        { isControlChannel: session.isControlChannel },
      );
    } finally {
      for (const msg of cleanupTargets) {
        msg?.delete().catch(() => undefined);
      }
    }
    return true;
  }

  private async handleControlChannelDirectRequest(
    message: Message,
    guild: Guild,
    internalGuildId: string,
  ): Promise<void> {
    const query = message.content.trim();
    if (!query) {
      await message.delete().catch(() => undefined);
      return;
    }

    const member = await this.resolveMember(guild, message.author.id);
    const actorName = member?.displayName || message.author.username;
    await this.processPlayQuery(message, guild, internalGuildId, actorName, query, {
      isControlChannel: true,
      actionLabel: '控制頻道直接點歌',
    });
  }

  // ==================== Command Handler ====================

  private async handleCommand(
    message: Message,
    guild: Guild,
    internalGuildId: string,
    parsed: ReturnType<typeof parseFluxerCommand> & {},
    isControlChannel: boolean,
  ): Promise<void> {
    const member = await this.resolveMember(guild, message.author.id);
    const actorName = member?.displayName || message.author.username;
    const player = this.players.getOrCreate(internalGuildId);
    const prefix = this.getPrefix();

    const requireControlAccess = async (): Promise<boolean> => {
      const err = this.checkPlaybackControlAccess(guild, member, message.author.id, internalGuildId);
      if (err) {
        await this.sendFeedback(message, internalGuildId, err, 'warn', { isControlChannel });
        return false;
      }
      return true;
    };

    try {
      switch (parsed.command) {
        case 'help': {
          const embed = buildFluxerHelpEmbed(prefix);
          await message.reply({ embeds: [embed] });
          return;
        }

        case 'play': {
          if (!parsed.argsText) {
            await this.sendFeedback(
              message,
              internalGuildId,
              `請輸入音樂網址或關鍵字，例如：\`${prefix}play <網址或歌名>\``,
              'warn',
              { isControlChannel },
            );
            return;
          }
          await this.processPlayQuery(message, guild, internalGuildId, actorName, parsed.argsText, {
            isControlChannel,
            actionLabel: '點歌',
          });
          return;
        }

        case 'spotify': {
          if (!parsed.argsText) {
            await this.sendFeedback(
              message,
              internalGuildId,
              `請輸入 Spotify 連結或關鍵字，例如：\`${prefix}spotify <關鍵字>\``,
              'warn',
              { isControlChannel },
            );
            return;
          }
          const settings = this.db.getGuildSettings(internalGuildId);
          if (settings.playbackSourceMode === 'youtube') {
            await this.sendFeedback(
              message,
              internalGuildId,
              `⚠️ 目前伺服器為 YouTube 模式，請先輸入 \`${prefix}settings source spotify\` 或 \`${prefix}settings source dual\` 啟用 Spotify。`,
              'warn',
              { isControlChannel },
            );
            return;
          }
          await this.processPlayQuery(message, guild, internalGuildId, actorName, parsed.argsText, {
            isControlChannel,
            actionLabel: 'Spotify 點歌',
            forceSource: 'spotify',
          });
          return;
        }

        case 'search': {
          if (!parsed.argsText) {
            await this.sendFeedback(
              message,
              internalGuildId,
              `請輸入搜尋關鍵字，例如：\`${prefix}search <歌名>\``,
              'warn',
              { isControlChannel },
            );
            return;
          }
          await this.handleSearchCommand(message, guild, internalGuildId, actorName, parsed.argsText, isControlChannel);
          return;
        }

        case 'join': {
          const voiceChannelId =
            this.voiceManager?.getVoiceChannelId(guild.id, message.author.id) ?? null;
          if (!voiceChannelId) {
            await this.sendFeedback(
              message,
              internalGuildId,
              '⚠️ 請先加入一個語音頻道。',
              'warn',
              { isControlChannel },
            );
            return;
          }
          const { channelName } = await this.joinVoiceChannelById(internalGuildId, voiceChannelId);
          await this.actionLogs.log({
            guildId: internalGuildId,
            actorId: message.author.id,
            actorName,
            source: 'fluxer',
            action: '加入語音頻道',
            details: `加入語音頻道「${channelName}」`,
          });
          await this.sendFeedback(
            message,
            internalGuildId,
            `🔊 已加入語音頻道 **${channelName}**`,
            'success',
            { isControlChannel },
          );
          return;
        }

        case 'leave': {
          if (!(await requireControlAccess())) return;
          player.disconnect(false);
          await this.actionLogs.log({
            guildId: internalGuildId,
            actorId: message.author.id,
            actorName,
            source: 'fluxer',
            action: '離開語音頻道',
            details: '已離開語音頻道（保留佇列）',
          });
          await this.sendFeedback(
            message,
            internalGuildId,
            '👋 已離開語音頻道（待播佇列已保留）。',
            'info',
            { isControlChannel },
          );
          return;
        }

        case 'pause': {
          if (!(await requireControlAccess())) return;
          const ok = player.pause();
          if (ok) {
            await this.actionLogs.log({
              guildId: internalGuildId,
              actorId: message.author.id,
              actorName,
              source: 'fluxer',
              action: '暫停播放',
              details: player.getCurrentTrack()?.title ?? '',
            });
          }
          await this.sendFeedback(
            message,
            internalGuildId,
            ok ? '⏸️ 已暫停播放。' : '⚠️ 目前沒有正在播放的曲目。',
            ok ? 'success' : 'warn',
            { isControlChannel },
          );
          return;
        }

        case 'resume': {
          if (!(await requireControlAccess())) return;
          const ok = player.resume();
          if (ok) {
            await this.actionLogs.log({
              guildId: internalGuildId,
              actorId: message.author.id,
              actorName,
              source: 'fluxer',
              action: '繼續播放',
              details: player.getCurrentTrack()?.title ?? '',
            });
          }
          await this.sendFeedback(
            message,
            internalGuildId,
            ok ? '▶️ 已繼續播放。' : '⚠️ 目前沒有可繼續播放的曲目。',
            ok ? 'success' : 'warn',
            { isControlChannel },
          );
          return;
        }

        case 'skip': {
          if (!(await requireControlAccess())) return;
          const count = Math.max(1, Number.parseInt(parsed.args[0] ?? '1', 10) || 1);
          const skipped = await player.skip(count);
          if (skipped) {
            await this.actionLogs.log({
              guildId: internalGuildId,
              actorId: message.author.id,
              actorName,
              source: 'fluxer',
              action: '跳過曲目',
              details: `跳過「${truncate(skipped.title, 60)}」${count > 1 ? `（共 ${count} 首）` : ''}`,
            });
          }
          await this.sendFeedback(
            message,
            internalGuildId,
            skipped ? `⏭️ 已跳過 **${truncate(skipped.title, 65)}**` : '⚠️ 目前沒有正在播放的曲目。',
            skipped ? 'success' : 'warn',
            { isControlChannel },
          );
          return;
        }

        case 'previous': {
          if (!(await requireControlAccess())) return;
          const prev = await player.previous();
          if (prev) {
            await this.actionLogs.log({
              guildId: internalGuildId,
              actorId: message.author.id,
              actorName,
              source: 'fluxer',
              action: '切換上一首',
              details: `切換至「${truncate(prev.title, 60)}」`,
            });
          }
          await this.sendFeedback(
            message,
            internalGuildId,
            prev ? `⏮️ 播放 **${truncate(prev.title, 65)}**` : '⚠️ 沒有上一首播放紀錄。',
            prev ? 'success' : 'warn',
            { isControlChannel },
          );
          return;
        }

        case 'stop': {
          if (!(await requireControlAccess())) return;
          player.stop();
          await this.actionLogs.log({
            guildId: internalGuildId,
            actorId: message.author.id,
            actorName,
            source: 'fluxer',
            action: '停止播放',
            details: '已停止播放並清空佇列',
          });
          await this.sendFeedback(
            message,
            internalGuildId,
            '⏹️ 已停止播放並清空佇列。',
            'info',
            { isControlChannel },
          );
          return;
        }

        case 'seek': {
          if (!(await requireControlAccess())) return;
          const sec = parseTimeToSeconds(parsed.argsText);
          if (sec === null) {
            await this.sendFeedback(
              message,
              internalGuildId,
              `⚠️ 時間格式錯誤，請輸入秒數或 \`mm:ss\`（例如 \`${prefix}seek 1:30\`）。`,
              'warn',
              { isControlChannel },
            );
            return;
          }
          const ok = await player.seek(sec);
          if (ok) {
            await this.actionLogs.log({
              guildId: internalGuildId,
              actorId: message.author.id,
              actorName,
              source: 'fluxer',
              action: '跳轉進度',
              details: `跳轉至 ${formatDuration(sec)}`,
            });
          }
          await this.sendFeedback(
            message,
            internalGuildId,
            ok ? `⏩ 已跳轉至 **${formatDuration(sec)}**` : '⚠️ 目前沒有正在播放的曲目。',
            ok ? 'success' : 'warn',
            { isControlChannel },
          );
          return;
        }

        case 'volume': {
          if (!parsed.args[0]) {
            await this.sendFeedback(
              message,
              internalGuildId,
              `🔊 目前音量：**${player.getSnapshot().volume}%**`,
              'info',
              { isControlChannel },
            );
            return;
          }
          if (!(await requireControlAccess())) return;
          const num = Number(parsed.args[0]);
          if (!Number.isFinite(num) || num < 0 || num > 150) {
            await this.sendFeedback(
              message,
              internalGuildId,
              '⚠️ 請輸入 0 ~ 150 之間的音量數值。',
              'warn',
              { isControlChannel },
            );
            return;
          }
          const vol = player.setVolume(num);
          await this.actionLogs.log({
            guildId: internalGuildId,
            actorId: message.author.id,
            actorName,
            source: 'fluxer',
            action: '調整音量',
            details: `音量設為 ${vol}%`,
          });
          await this.sendFeedback(
            message,
            internalGuildId,
            `🔊 音量已設為 **${vol}%**`,
            'success',
            { isControlChannel },
          );
          return;
        }

        case 'loop': {
          if (!(await requireControlAccess())) return;
          const arg = parsed.args[0]?.toLowerCase();
          let mode: LoopMode;
          if (arg === 'off' || arg === 'track' || arg === 'queue') {
            mode = player.setLoopMode(arg);
          } else {
            mode = player.cycleLoopMode();
          }
          const label = mode === 'track' ? '單曲循環' : mode === 'queue' ? '佇列循環' : '關閉';
          await this.actionLogs.log({
            guildId: internalGuildId,
            actorId: message.author.id,
            actorName,
            source: 'fluxer',
            action: '切換循環模式',
            details: label,
          });
          await this.sendFeedback(
            message,
            internalGuildId,
            `🔁 循環模式已設為：**${label}**`,
            'success',
            { isControlChannel },
          );
          return;
        }

        case 'shuffle': {
          if (!(await requireControlAccess())) return;
          const n = player.shuffleQueue();
          await this.actionLogs.log({
            guildId: internalGuildId,
            actorId: message.author.id,
            actorName,
            source: 'fluxer',
            action: '隨機打亂佇列',
            details: `已打亂 ${n} 首待播曲目`,
          });
          await this.sendFeedback(
            message,
            internalGuildId,
            n > 0 ? `🔀 已隨機打亂 **${n}** 首佇列曲目。` : '⚠️ 佇列目前為空。',
            n > 0 ? 'success' : 'warn',
            { isControlChannel },
          );
          return;
        }

        case 'nowplaying': {
          const embed = buildFluxerNowPlayingEmbed(player.getSnapshot());
          await message.reply({ embeds: [embed] });
          return;
        }

        case 'queue': {
          const page = Math.max(1, Number.parseInt(parsed.args[0] ?? '1', 10) || 1);
          const embed = buildFluxerQueueEmbed(player.getSnapshot(), page);
          await message.reply({ embeds: [embed] });
          return;
        }

        case 'remove': {
          if (!(await requireControlAccess())) return;
          const idx = Number.parseInt(parsed.args[0] ?? '', 10);
          if (!Number.isInteger(idx) || idx < 1) {
            await this.sendFeedback(
              message,
              internalGuildId,
              `⚠️ 請指定要移除的曲目編號，例如：\`${prefix}remove 1\``,
              'warn',
              { isControlChannel },
            );
            return;
          }
          const removed = player.removeTracksByIndices([idx - 1]);
          if (removed.length === 0) {
            await this.sendFeedback(
              message,
              internalGuildId,
              '⚠️ 找不到該編號的佇列曲目。',
              'warn',
              { isControlChannel },
            );
            return;
          }
          await this.actionLogs.log({
            guildId: internalGuildId,
            actorId: message.author.id,
            actorName,
            source: 'fluxer',
            action: '移除佇列曲目',
            details: `移除「${truncate(removed[0].title, 60)}」`,
          });
          await this.sendFeedback(
            message,
            internalGuildId,
            `🗑️ 已移出佇列：**${truncate(removed[0].title, 65)}**`,
            'success',
            { isControlChannel },
          );
          return;
        }

        case 'move': {
          if (!(await requireControlAccess())) return;
          const from = Number.parseInt(parsed.args[0] ?? '', 10);
          const to = Number.parseInt(parsed.args[1] ?? '', 10);
          if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < 1) {
            await this.sendFeedback(
              message,
              internalGuildId,
              `⚠️ 用法：\`${prefix}move <原編號> <目標編號>\``,
              'warn',
              { isControlChannel },
            );
            return;
          }
          const ok = player.moveTrack(from - 1, to - 1);
          if (ok) {
            await this.actionLogs.log({
              guildId: internalGuildId,
              actorId: message.author.id,
              actorName,
              source: 'fluxer',
              action: '調整佇列順序',
              details: `將第 ${from} 首移至第 ${to} 首`,
            });
          }
          await this.sendFeedback(
            message,
            internalGuildId,
            ok ? `↕️ 已將第 ${from} 首移動至第 ${to} 首。` : '⚠️ 編號超出佇列範圍。',
            ok ? 'success' : 'warn',
            { isControlChannel },
          );
          return;
        }

        case 'clear': {
          if (!(await requireControlAccess())) return;
          const n = player.clearQueue();
          await this.actionLogs.log({
            guildId: internalGuildId,
            actorId: message.author.id,
            actorName,
            source: 'fluxer',
            action: '清空佇列',
            details: `已清空 ${n} 首待播曲目`,
          });
          await this.sendFeedback(
            message,
            internalGuildId,
            `🧹 已清空 **${n}** 首待播曲目。`,
            'info',
            { isControlChannel },
          );
          return;
        }

        case 'default-playlist': {
          await this.handleDefaultPlaylistCommand(
            message,
            guild,
            member,
            internalGuildId,
            actorName,
            parsed.args,
            isControlChannel,
          );
          return;
        }

        case 'setup-channel': {
          if (!this.hasManageGuild(guild, member, message.author.id)) {
            await this.sendFeedback(
              message,
              internalGuildId,
              '⚠️ 只有擁有管理伺服器權限的成員才能部署常駐控制面板。',
              'warn',
              { isControlChannel },
            );
            return;
          }
          await this.panelManager.deployControlPanel(internalGuildId, message.channelId);
          await this.actionLogs.log({
            guildId: internalGuildId,
            actorId: message.author.id,
            actorName,
            source: 'fluxer',
            action: '部署播放狀態控制面板',
            details: `頻道 ID：${message.channelId}`,
          });
          await message.delete().catch(() => undefined);
          return;
        }

        case 'settings': {
          await this.handleSettingsCommand(
            message,
            guild,
            member,
            internalGuildId,
            actorName,
            parsed.args,
            isControlChannel,
          );
          return;
        }

        case 'cache': {
          const sub = parsed.args[0]?.toLowerCase();
          if (sub === 'prune') {
            if (!this.hasManageGuild(guild, member, message.author.id)) {
              await this.sendFeedback(
                message,
                internalGuildId,
                '⚠️ 只有管理員能清理緩存。',
                'warn',
                { isControlChannel },
              );
              return;
            }
            const yt = this.cache.pruneUnused('youtube');
            const sp = this.cache.pruneUnused('spotify');
            await this.sendFeedback(
              message,
              internalGuildId,
              `🧹 清理完成：YouTube 釋放 ${formatBytes(yt.freedBytes)}（${yt.removedCount} 檔）、Spotify 釋放 ${formatBytes(sp.freedBytes)}（${sp.removedCount} 檔）。`,
              'success',
              { isControlChannel },
            );
            return;
          }
          const embed = buildFluxerCacheEmbed(this.cache.getStats(), this.cache.getSpotifyStats());
          await message.reply({ embeds: [embed] });
          return;
        }

        case 'web': {
          await this.handleWebLinkCommand(
            message,
            guild,
            member,
            internalGuildId,
            actorName,
            isControlChannel,
          );
          return;
        }

        default:
          return;
      }
    } catch (err) {
      await this.sendFeedback(
        message,
        internalGuildId,
        `❌ 執行失敗：${(err as Error).message}`,
        'error',
        { isControlChannel },
      );
    }
  }

  private async processPlayQuery(
    message: Message,
    guild: Guild,
    internalGuildId: string,
    actorName: string,
    query: string,
    options: {
      isControlChannel: boolean;
      actionLabel: string;
      forceSource?: 'youtube' | 'spotify';
    },
  ): Promise<void> {
    const settings = this.db.getGuildSettings(internalGuildId);
    const voiceChannelId = await this.ensureUserVoiceAndJoin(
      guild,
      message.author.id,
      internalGuildId,
    );
    const { query: resolvedQuery, analysis } = await this.ytdlp.prepareQuery(query);
    const modeErr = validateQueryForMode(analysis, settings.playbackSourceMode);
    if (modeErr) {
      await this.sendFeedback(message, internalGuildId, `⚠️ ${modeErr}`, 'warn', {
        isControlChannel: options.isControlChannel,
      });
      return;
    }

    if (analysis.isPlaylist) {
      const playlist = await this.ytdlp.inspectPlaylist(resolvedQuery);
      if (playlist.entries.length === 0) {
        await this.sendFeedback(
          message,
          internalGuildId,
          '❌ 此合輯連結中沒有可播放的曲目。',
          'error',
          { isControlChannel: options.isControlChannel },
        );
        return;
      }

      const channel = await this.resolveSendableChannel(message.channelId);
      if (!channel) return;
      const embed = buildFluxerPlaylistPickerEmbed(playlist, `<@${message.author.id}>`);
      const promptMsg = options.isControlChannel
        ? await channel.send({ embeds: [embed] })
        : await message.reply({ embeds: [embed] });

      const pickerKey = `${message.channelId}:${message.author.id}`;
      const timeout = setTimeout(() => {
        const cur = this.pendingPickers.get(pickerKey);
        if (cur && cur.promptMessage.id === promptMsg.id) {
          this.pendingPickers.delete(pickerKey);
          promptMsg.delete().catch(() => undefined);
          if (options.isControlChannel) {
            message.delete().catch(() => undefined);
          }
        }
      }, 120_000);
      timeout.unref?.();

      this.registerPickerSession(pickerKey, {
        kind: 'playlist',
        internalGuildId,
        rawGuildId: guild.id,
        channelId: message.channelId,
        userId: message.author.id,
        userName: actorName,
        voiceChannelId,
        playlist,
        promptMessage: promptMsg,
        sourceMessage: options.isControlChannel ? message : undefined,
        isControlChannel: options.isControlChannel,
        timeout,
      });
      return;
    }

    const track = await this.ytdlp.resolveSingleTrack(
      resolvedQuery,
      { id: message.author.id, name: actorName },
      { sourceMode: options.forceSource ?? settings.playbackSourceMode },
    );

    const player = this.players.getOrCreate(internalGuildId);
    const { added } = player.enqueue([track]);

    if (added.length > 0) {
      await this.actionLogs.log({
        guildId: internalGuildId,
        actorId: message.author.id,
        actorName,
        source: 'fluxer',
        action: options.actionLabel,
        details: `已加入「${track.title}」(${formatDuration(track.durationSec)})`,
      });
      await this.sendFeedback(
        message,
        internalGuildId,
        `✅ <@${message.author.id}> 已加入佇列：**${truncate(track.title, 70)}** \`[${formatDuration(track.durationSec)}]\``,
        'success',
        { isControlChannel: options.isControlChannel },
      );
    } else {
      await this.sendFeedback(
        message,
        internalGuildId,
        '⚠️ 佇列已達上限。',
        'warn',
        { isControlChannel: options.isControlChannel },
      );
    }
  }

  private async handleSearchCommand(
    message: Message,
    guild: Guild,
    internalGuildId: string,
    actorName: string,
    query: string,
    isControlChannel: boolean,
  ): Promise<void> {
    const settings = this.db.getGuildSettings(internalGuildId);
    const voiceChannelId = await this.ensureUserVoiceAndJoin(
      guild,
      message.author.id,
      internalGuildId,
    );
    const searchSource: 'youtube' | 'spotify' =
      settings.playbackSourceMode === 'spotify' ? 'spotify' : 'youtube';
    const entries = await this.ytdlp.searchTracks(query, 10, searchSource);
    if (entries.length === 0) {
      await this.sendFeedback(message, internalGuildId, '🔍 找不到相關曲目。', 'warn', {
        isControlChannel,
      });
      return;
    }

    const channel = await this.resolveSendableChannel(message.channelId);
    if (!channel) return;
    const embed = buildFluxerSearchPickerEmbed(query, entries, searchSource);
    const promptMsg = isControlChannel
      ? await channel.send({ embeds: [embed] })
      : await message.reply({ embeds: [embed] });

    const pickerKey = `${message.channelId}:${message.author.id}`;
    const timeout = setTimeout(() => {
      const cur = this.pendingPickers.get(pickerKey);
      if (cur && cur.promptMessage.id === promptMsg.id) {
        this.pendingPickers.delete(pickerKey);
        promptMsg.delete().catch(() => undefined);
        if (isControlChannel) {
          message.delete().catch(() => undefined);
        }
      }
    }, 120_000);
    timeout.unref?.();

    this.registerPickerSession(pickerKey, {
      kind: 'search',
      internalGuildId,
      rawGuildId: guild.id,
      channelId: message.channelId,
      userId: message.author.id,
      userName: actorName,
      voiceChannelId,
      entries,
      source: searchSource,
      promptMessage: promptMsg,
      sourceMessage: isControlChannel ? message : undefined,
      isControlChannel,
      timeout,
    });
  }

  private async handleDefaultPlaylistCommand(
    message: Message,
    guild: Guild,
    member: GuildMember | null,
    internalGuildId: string,
    actorName: string,
    args: string[],
    isControlChannel: boolean,
  ): Promise<void> {
    const sub = (args[0] ?? 'view').toLowerCase();
    const rest = args.slice(1).join(' ').trim();
    const player = this.players.getOrCreate(internalGuildId);
    const settings = this.db.getGuildSettings(internalGuildId);

    if (sub === 'view' || sub === 'list') {
      const page = Math.max(1, Number.parseInt(args[1] ?? '1', 10) || 1);
      const active = this.db.getDefaultPlaylist(internalGuildId);
      const all = this.db.listDefaultPlaylists(internalGuildId);
      const tracks = this.db.listDefaultPlaylistTracks(internalGuildId);
      const embed = buildFluxerDefaultPlaylistEmbed(settings, active, all, tracks, page);
      await message.reply({ embeds: [embed] });
      return;
    }

    const accessErr = this.checkPlaybackControlAccess(
      guild,
      member,
      message.author.id,
      internalGuildId,
    );
    if (accessErr) {
      await this.sendFeedback(message, internalGuildId, accessErr, 'warn', { isControlChannel });
      return;
    }

    if (sub === 'use' || sub === 'switch') {
      if (!rest) {
        await this.sendFeedback(
          message,
          internalGuildId,
          '⚠️ 請提供要切換的預設歌單名稱。',
          'warn',
          { isControlChannel },
        );
        return;
      }
      const all = this.db.listDefaultPlaylists(internalGuildId);
      const target = all.find((p) => p.name.toLowerCase() === rest.toLowerCase());
      if (!target) {
        await this.sendFeedback(
          message,
          internalGuildId,
          `⚠️ 找不到名稱為「${rest}」的預設歌單。`,
          'warn',
          { isControlChannel },
        );
        return;
      }
      player.selectDefaultPlaylist(target.id);
      this.panelManager.scheduleRefresh(internalGuildId, 200);
      await this.sendFeedback(
        message,
        internalGuildId,
        `🎶 已切換預設歌單為 **${target.name}**（${target.trackCount} 首）。`,
        'success',
        { isControlChannel },
      );
      return;
    }

    if (sub === 'play') {
      await this.ensureUserVoiceAndJoin(guild, message.author.id, internalGuildId);
      const res = player.startDefaultPlaylist();
      const msgMap: Record<string, string> = {
        started: '🎶 已開始播放預設播放清單！',
        already_playing_user: 'ℹ️ 目前正在播放使用者點播的曲目。',
        already_playing_default: 'ℹ️ 目前已在播放預設播放清單。',
        empty: '⚠️ 使用中的預設歌單目前是空的。',
        disabled: '⚠️ 本伺服器已停用預設播放清單自動播放。',
        not_connected: '⚠️ 機器人尚未連線至語音頻道。',
        no_humans: '⚠️ 語音頻道內沒有真人成員。',
      };
      await this.sendFeedback(
        message,
        internalGuildId,
        msgMap[res] ?? '⚠️ 無法啟動預設歌單。',
        res === 'started' ? 'success' : 'info',
        { isControlChannel },
      );
      return;
    }

    if (sub === 'add') {
      if (!rest) {
        await this.sendFeedback(
          message,
          internalGuildId,
          '⚠️ 請提供要加入預設歌單的連結或關鍵字。',
          'warn',
          { isControlChannel },
        );
        return;
      }
      const { query: resolvedQuery, analysis } = await this.ytdlp.prepareQuery(rest);
      const modeErr = validateQueryForMode(analysis, settings.playbackSourceMode);
      if (modeErr) {
        await this.sendFeedback(message, internalGuildId, `⚠️ ${modeErr}`, 'warn', {
          isControlChannel,
        });
        return;
      }
      let items: Array<{
        trackKey: string;
        title: string;
        author: string;
        url: string;
        durationSec: number;
        thumbnail: string | null;
        source: string;
      }> = [];
      if (analysis.isPlaylist) {
        const pl = await this.ytdlp.inspectPlaylist(resolvedQuery);
        items = pl.entries.map((e) => ({
          trackKey: e.trackKey,
          title: e.title,
          author: e.author,
          url: e.url,
          durationSec: e.durationSec,
          thumbnail: e.thumbnail,
          source: pl.source,
        }));
      } else {
        const track = await this.ytdlp.resolveSingleTrack(
          resolvedQuery,
          { id: message.author.id, name: actorName },
          { sourceMode: settings.playbackSourceMode },
        );
        items = [track];
      }
      const res = this.db.addDefaultPlaylistTracks(
        internalGuildId,
        items.map((it) => ({
          ...it,
          addedById: message.author.id,
          addedByName: actorName,
        })),
      );
      player.onDefaultPlaylistChanged();
      this.panelManager.scheduleRefresh(internalGuildId, 200);
      await this.sendFeedback(
        message,
        internalGuildId,
        `✅ 已新增 **${res.added.length}** 首至預設歌單${res.skippedDuplicates > 0 ? `（略過 ${res.skippedDuplicates} 首重複）` : ''}。`,
        'success',
        { isControlChannel },
      );
      return;
    }

    if (sub === 'remove') {
      const idx = Number.parseInt(args[1] ?? '', 10);
      if (!Number.isInteger(idx) || idx < 1) {
        await this.sendFeedback(
          message,
          internalGuildId,
          '⚠️ 請提供要移除的編號（從 1 開始）。',
          'warn',
          { isControlChannel },
        );
        return;
      }
      const removed = this.db.removeDefaultPlaylistTrackByIndex(internalGuildId, idx - 1);
      player.onDefaultPlaylistChanged();
      this.panelManager.scheduleRefresh(internalGuildId, 200);
      await this.sendFeedback(
        message,
        internalGuildId,
        removed ? `🗑️ 已從預設歌單移除：**${truncate(removed.title, 65)}**` : '⚠️ 找不到該編號。',
        removed ? 'success' : 'warn',
        { isControlChannel },
      );
      return;
    }

    if (sub === 'clear') {
      const n = this.db.clearDefaultPlaylist(internalGuildId);
      player.onDefaultPlaylistChanged();
      this.panelManager.scheduleRefresh(internalGuildId, 200);
      await this.sendFeedback(
        message,
        internalGuildId,
        `🧹 已清空預設歌單（共 ${n} 首）。`,
        'info',
        { isControlChannel },
      );
      return;
    }

    if (sub === 'config') {
      const key = args[1]?.toLowerCase();
      const val = args[2]?.toLowerCase();
      if (key === 'enabled' && (val === 'on' || val === 'off')) {
        this.db.updateGuildSettings(internalGuildId, { defaultPlaylistEnabled: val === 'on' });
      } else if (key === 'mode' && (val === 'shuffle' || val === 'sequential')) {
        this.db.updateGuildSettings(internalGuildId, {
          defaultPlaylistMode: val as DefaultPlaylistMode,
        });
      } else if (key === 'interrupt' && (val === 'on' || val === 'off')) {
        this.db.updateGuildSettings(internalGuildId, {
          defaultPlaylistInterruptOnRequest: val === 'on',
        });
      } else {
        await this.sendFeedback(
          message,
          internalGuildId,
          `⚠️ 用法：\`${this.getPrefix()}dp config <enabled on|off | mode shuffle|sequential | interrupt on|off>\``,
          'warn',
          { isControlChannel },
        );
        return;
      }
      player.onSettingsChanged(false);
      this.panelManager.scheduleRefresh(internalGuildId, 200);
      await this.sendFeedback(message, internalGuildId, '✅ 已更新預設歌單設定。', 'success', {
        isControlChannel,
      });
      return;
    }

    await this.sendFeedback(
      message,
      internalGuildId,
      `⚠️ 不支援的子指令，可用：\`view\`、\`add\`、\`remove\`、\`clear\`、\`play\`、\`use\`、\`config\``,
      'warn',
      { isControlChannel },
    );
  }

  private async handleSettingsCommand(
    message: Message,
    guild: Guild,
    member: GuildMember | null,
    internalGuildId: string,
    actorName: string,
    args: string[],
    isControlChannel: boolean,
  ): Promise<void> {
    const settings = this.db.getGuildSettings(internalGuildId);
    if (args.length === 0) {
      const embed = buildFluxerSettingsEmbed(settings, this.getPrefix());
      await message.reply({ embeds: [embed] });
      return;
    }

    if (!this.hasManageGuild(guild, member, message.author.id)) {
      await this.sendFeedback(
        message,
        internalGuildId,
        '⚠️ 只有擁有管理伺服器權限的成員才能修改伺服器設定。',
        'warn',
        { isControlChannel },
      );
      return;
    }

    const key = args[0].toLowerCase();
    const rawVal = args[1] ?? '';
    const val = rawVal.toLowerCase();
    const player = this.players.getOrCreate(internalGuildId);
    let normChanged = false;
    let desc = '';

    if (key === 'source' && (val === 'youtube' || val === 'spotify' || val === 'dual')) {
      this.db.updateGuildSettings(internalGuildId, {
        playbackSourceMode: val as PlaybackSourceMode,
      });
      desc = `播放音源模式設為 ${val}`;
    } else if (key === 'volume') {
      const num = Number(rawVal);
      if (!Number.isFinite(num) || num < 0 || num > 150) {
        throw new Error('預設音量須為 0 ~ 150 之間的數字。');
      }
      this.db.updateGuildSettings(internalGuildId, { defaultVolume: Math.round(num) });
      desc = `預設音量設為 ${Math.round(num)}%`;
    } else if (key === 'normalize' && (val === 'on' || val === 'off')) {
      this.db.updateGuildSettings(internalGuildId, { normalizeVolume: val === 'on' });
      normChanged = true;
      desc = `EBU R128 標準化音量：${val === 'on' ? '開啟' : '關閉'}`;
    } else if (key === 'direct-request' && (val === 'on' || val === 'off')) {
      this.db.updateGuildSettings(internalGuildId, { controlChannelDirectRequest: val === 'on' });
      desc = `控制頻道直接點歌：${val === 'on' ? '開啟' : '關閉'}`;
    } else if (key === 'same-vc' && (val === 'on' || val === 'off')) {
      this.db.updateGuildSettings(internalGuildId, { requireSameVoiceChannel: val === 'on' });
      desc = `同語音頻道操作限制：${val === 'on' ? '開啟' : '關閉'}`;
    } else if (key === 'empty-timeout') {
      const sec = Number.parseInt(rawVal, 10);
      if (!Number.isInteger(sec) || sec < 0 || sec > 86400) {
        throw new Error('無人退出秒數須為 0 ~ 86400 之間的整數。');
      }
      this.db.updateGuildSettings(internalGuildId, { emptyChannelTimeoutSec: sec });
      desc = `無人自動退出時間設為 ${sec} 秒`;
    } else if (key === 'dj-role') {
      const roleId = val === 'off' || val === 'none' ? null : rawVal.replace(/[<@&>]/g, '');
      this.db.updateGuildSettings(internalGuildId, { djRoleId: roleId || null });
      desc = roleId ? `DJ 身分組設為 <@&${roleId}>` : '已取消 DJ 身分組限制';
    } else if (key === 'log-channel') {
      if (val === 'off' || val === 'none') {
        this.db.updateGuildSettings(internalGuildId, { logEnabled: false, logChannelId: null });
        desc = '已關閉紀錄頻道';
      } else {
        const chId = rawVal.replace(/[<#>]/g, '');
        this.db.updateGuildSettings(internalGuildId, { logEnabled: true, logChannelId: chId });
        desc = `紀錄頻道設為 <#${chId}>`;
      }
    } else {
      await this.sendFeedback(
        message,
        internalGuildId,
        `⚠️ 支援的快速設定項目：\`source <youtube|spotify|dual>\`、\`volume <0-150>\`、\`normalize <on|off>\`、\`direct-request <on|off>\`、\`same-vc <on|off>\`、\`empty-timeout <秒數>\`、\`dj-role <@身分組|off>\`、\`log-channel <#頻道|off>\``,
        'warn',
        { isControlChannel },
      );
      return;
    }

    player.onSettingsChanged(normChanged);
    this.panelManager.scheduleRefresh(internalGuildId, 200);
    await this.actionLogs.log({
      guildId: internalGuildId,
      actorId: message.author.id,
      actorName,
      source: 'fluxer',
      action: '更新伺服器設定',
      details: desc,
    });
    await this.sendFeedback(message, internalGuildId, `✅ ${desc}`, 'success', {
      isControlChannel,
    });
  }

  private async handleWebLinkCommand(
    message: Message,
    guild: Guild,
    member: GuildMember | null,
    internalGuildId: string,
    actorName: string,
    isControlChannel: boolean,
  ): Promise<void> {
    const err = this.checkWebAccessPermission(guild, member, message.author.id, internalGuildId);
    if (err) {
      await this.sendFeedback(message, internalGuildId, err, 'warn', { isControlChannel });
      return;
    }

    const global = this.db.getGlobalSettings();
    const baseUrl = normalizePublicUrl(global.webPublicUrl || this.config.webPublicUrl);
    if (!baseUrl) {
      await this.sendFeedback(
        message,
        internalGuildId,
        '⚠️ 尚未設定網頁公開網址（`WEB_PUBLIC_URL` 或網頁全域設定），無法產生限時連結。',
        'warn',
        { isControlChannel },
      );
      return;
    }

    const settings = this.db.getGuildSettings(internalGuildId);
    const token = signMagicAccessToken(this.config.webSessionSecret, {
      guildId: internalGuildId,
      userId: message.author.id,
      username: actorName,
      expiresAt: Date.now() + settings.webAccessTtlMin * 60_000,
    });
    const loginUrl = `${baseUrl}/api/auth/magic?token=${encodeURIComponent(token)}`;

    // Send magic link privately via DM so the personal login token is never exposed in a public channel
    try {
      const dm = await message.author.createDM();
      await dm.send({
        embeds: [
          buildFluxerNoticeEmbed(
            `🔐 **${guild.name}** 限時網頁控制台連結（有效 **${settings.webAccessTtlMin} 分鐘**）：\n${loginUrl}\n\n請勿將此連結轉傳給他人。`,
            'success',
          ),
        ],
      });
      await this.sendFeedback(
        message,
        internalGuildId,
        `📩 <@${message.author.id}> 已透過私人訊息發送限時網頁控制台連結（有效 ${settings.webAccessTtlMin} 分鐘）。`,
        'success',
        { isControlChannel },
      );
    } catch {
      await this.sendFeedback(
        message,
        internalGuildId,
        '⚠️ 無法傳送私人訊息給您（為保護安全，限時登入連結不會公開張貼於伺服器頻道，請開啟私訊權限後再試）。',
        'warn',
        { isControlChannel },
      );
    }
  }

  // ==================== Control Panel Emoji Reaction Controls ====================

  private async handleMessageReactionAdd(payload: MessageReactionPayload): Promise<void> {
    if (!this.client) return;
    if (this.client.user?.id && payload.userId === this.client.user.id) return;
    if (payload.user?.bot) return;

    const rawGuildId =
      payload.reaction.guildId ??
      payload.message?.guildId ??
      (payload.channel && 'guildId' in payload.channel
        ? (payload.channel as { guildId?: string | null }).guildId ?? null
        : null);
    if (!rawGuildId) return;

    const internalGuildId = toInternalGuildId('fluxer', rawGuildId);
    const settings = this.db.getGuildSettings(internalGuildId);
    if (!settings.controlChannelId || !settings.controlMessageId) return;
    if (
      payload.channelId !== settings.controlChannelId ||
      payload.messageId !== settings.controlMessageId
    ) {
      return;
    }

    const emojiName = payload.emoji.name ?? '';
    const isControlEmoji = isFluxerPanelReaction(emojiName);

    // Always try to remove user's reaction (so control buttons stay reusable; clean stray emojis if configured)
    if (isControlEmoji || settings.controlPanelRemoveReactions) {
      void payload.reaction
        .fetchMessage()
        .then((msg) => msg.removeReaction(payload.reaction.emojiIdentifier, payload.userId))
        .catch(() => undefined);
    }

    if (!isControlEmoji) return;

    const guild = this.client.guilds.get(rawGuildId);
    if (!guild) return;
    const member = payload.member ?? (await this.resolveMember(guild, payload.userId));
    const accessErr = this.checkPlaybackControlAccess(guild, member, payload.userId, internalGuildId);
    if (accessErr) {
      const channel = await this.resolveSendableChannel(payload.channelId);
      if (channel) {
        const sent = await channel
          .send({ embeds: [buildFluxerNoticeEmbed(`<@${payload.userId}> ${accessErr}`, 'warn')] })
          .catch(() => null);
        if (sent) schedulePairedDelete([sent], 6000);
      }
      return;
    }

    const actorName = member?.displayName || payload.user?.username || payload.userId;
    await this.executePanelReactionAction(
      emojiName,
      internalGuildId,
      payload.userId,
      actorName,
    );
  }

  private async executePanelReactionAction(
    emoji: FluxerPanelReaction,
    internalGuildId: string,
    userId: string,
    actorName: string,
  ): Promise<void> {
    const player = this.players.getOrCreate(internalGuildId);
    let action = '';
    let details = '';

    try {
      switch (emoji) {
        case '⏯️': {
          const st = player.togglePause();
          action = st === 'paused' ? '面板暫停' : '面板續播';
          details = st === 'paused' ? '透過控制面板暫停播放' : '透過控制面板繼續播放';
          break;
        }
        case '⏮️': {
          const prev = await player.previous();
          action = '面板上一首';
          details = prev ? `切換至「${truncate(prev.title, 50)}」` : '重播目前曲目';
          break;
        }
        case '⏭️': {
          const skipped = await player.skip(1);
          action = '面板跳過';
          details = skipped ? `跳過「${truncate(skipped.title, 50)}」` : '跳過';
          break;
        }
        case '⏹️': {
          player.stop();
          action = '面板停止';
          details = '停止播放並清空佇列';
          break;
        }
        case '🔁': {
          const mode = player.cycleLoopMode();
          action = '面板循環模式';
          details = `循環模式設為 ${mode}`;
          break;
        }
        case '🔀': {
          const n = player.shuffleQueue();
          action = '面板隨機打亂';
          details = `打亂 ${n} 首佇列曲目`;
          break;
        }
        case '🔉': {
          const cur = player.getSnapshot().volume;
          const next = player.setVolume(cur - 10);
          action = '面板調降音量';
          details = `音量設為 ${next}%`;
          break;
        }
        case '🔊': {
          const cur = player.getSnapshot().volume;
          const next = player.setVolume(cur + 10);
          action = '面板調高音量';
          details = `音量設為 ${next}%`;
          break;
        }
        case '👋': {
          player.disconnect(false);
          action = '面板離開語音';
          details = '離開語音頻道（保留佇列）';
          break;
        }
      }

      if (action) {
        await this.actionLogs.log({
          guildId: internalGuildId,
          actorId: userId,
          actorName,
          source: 'fluxer',
          action,
          details,
        });
      }
    } catch (err) {
      console.warn(`[FluxerBot] 控制面板反應操作失敗 (${emoji}):`, (err as Error).message);
    }
  }
}
