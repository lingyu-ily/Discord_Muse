import crypto from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  EmbedBuilder,
  GatewayIntentBits,
  GuildMember,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Message,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
  type VoiceBasedChannel,
  type VoiceState,
} from 'discord.js';
import type { CacheManager } from '../audio/cacheManager.js';
import type { PlayerManager } from '../audio/playerManager.js';
import { analyzeInputUrl } from '../audio/playlistUrl.js';
import type { YtDlpService } from '../audio/ytdlp.js';
import type { AppConfig } from '../config.js';
import type { AppDatabase } from '../db/repositories.js';
import type { ActionLogService } from '../services/actionLogService.js';
import type { ActionReplyMode, LoopMode, PlaylistEntry } from '../types/music.js';
import { formatBytes, formatDuration, parseTimeToSeconds, truncate } from '../utils/format.js';
import { registerSlashCommands } from './deployCommands.js';
import {
  PlaylistPickerStore,
  buildPlaylistPickerPayload,
  handlePlaylistPickerInteraction,
  playlistEntriesToTracks,
} from './interactions/playlistPicker.js';
import {
  handleQueueManagerInteraction,
  openEphemeralQueueManager,
} from './interactions/queueManager.js';
import type { ControlPanelManager } from './panelManager.js';
import { renderPlayerPanel } from './panelRenderer.js';
import type { PresenceManager } from './presenceManager.js';

interface SearchSession {
  userId: string;
  guildId: string;
  voiceChannelId: string;
  entries: PlaylistEntry[];
  createdAt: number;
}

export class DiscordBot {
  public readonly client: Client;
  private readonly playlistStore = new PlaylistPickerStore();
  private readonly searchSessions = new Map<string, SearchSession>();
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
  ) {
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
      ],
    });

    this.attachPlayerSystemLogs();
    this.registerEventHandlers();
  }

  isReady(): boolean {
    return this.ready;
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
    await this.client.destroy();
  }

  private attachPlayerSystemLogs(): void {
    this.players.on('emptyPaused', ({ guildId, emptyLeaveAt }: { guildId: string; emptyLeaveAt: number | null }) => {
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
      void this.actionLogs.log({
        guildId,
        actorId: 'system',
        actorName: 'Discord Muse',
        source: 'system',
        action: '曲目播放錯誤',
        details: `跳過「${track.title}」：${error}`,
      });
    });
  }

  private registerEventHandlers(): void {
    this.client.once('ready', (c) => {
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

  listGuildSummaries() {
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

  private async ensureUserVoiceAndJoin(member: GuildMember, guildId: string): Promise<VoiceBasedChannel> {
    const voiceChannel = member.voice.channel;
    if (!voiceChannel) {
      throw new Error('請先加入一個語音頻道再操作音樂播放。');
    }
    const player = this.players.getOrCreate(guildId);
    if (!player.getVoiceChannelId()) {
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

  private async handleControlChannelMessage(message: Message): Promise<void> {
    if (message.author.bot || !message.guild || !message.member) return;
    const settings = this.db.getGuildSettings(message.guild.id);
    if (!settings.controlChannelId || message.channel.id !== settings.controlChannelId) return;
    if (!settings.controlChannelDirectRequest) return;

    const query = message.content.trim();
    // Delete user's raw input message so the control panel remains clean & anchored
    await message.delete().catch(() => undefined);
    if (!query) return;

    const guildId = message.guild.id;
    const actorName = message.member.displayName || message.author.username;

    try {
      const voiceChannel = await this.ensureUserVoiceAndJoin(message.member, guildId);
      const analysis = analyzeInputUrl(query);

      if (analysis.isPlaylist) {
        const playlist = await this.ytdlp.inspectPlaylist(query);
        if (playlist.entries.length === 0) {
          await this.sendTemporaryChannelNotice(message.channel, `❌ <@${message.author.id}> 此合輯連結中沒有可播放的曲目。`);
          return;
        }
        const session = this.playlistStore.create({
          guildId,
          userId: message.author.id,
          userName: actorName,
          voiceChannelId: voiceChannel.id,
          playlist,
        });
        const payload = buildPlaylistPickerPayload(session, 0);
        if ('send' in message.channel) {
          const sent = await message.channel.send({
            content: `<@${message.author.id}> 請選擇要從合輯加入的曲目（此選單將於 2 分鐘後自動清理）：`,
            ...payload,
          });
          setTimeout(() => {
            sent.delete().catch(() => undefined);
          }, 120_000).unref?.();
        }
        return;
      }

      const track = await this.ytdlp.resolveSingleTrack(query, {
        id: message.author.id,
        name: actorName,
      });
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
        );
      } else {
        await this.sendTemporaryChannelNotice(message.channel, `⚠️ <@${message.author.id}> 佇列已達上限。`);
      }
    } catch (err) {
      await this.sendTemporaryChannelNotice(
        message.channel,
        `❌ <@${message.author.id}> 點歌失敗：${(err as Error).message}`,
      );
    }
  }

  private async sendTemporaryChannelNotice(
    channel: Message['channel'],
    content: string,
    seconds = 8,
  ): Promise<void> {
    if (!('send' in channel)) return;
    try {
      const msg = await channel.send({ content });
      setTimeout(() => {
        msg.delete().catch(() => undefined);
      }, seconds * 1000).unref?.();
    } catch {
      // ignore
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
        if (await handleQueueManagerInteraction(interaction, this.players, this.actionLogs)) return;
        if (
          await handlePlaylistPickerInteraction(interaction, this.playlistStore, (sess, entries, inter) =>
            this.enqueuePlaylistSelection(sess, entries, inter),
          )
        ) {
          return;
        }
        await this.handlePlayerButton(interaction);
        return;
      }
      if (interaction.isStringSelectMenu()) {
        if (await handleQueueManagerInteraction(interaction, this.players, this.actionLogs)) return;
        if (
          await handlePlaylistPickerInteraction(interaction, this.playlistStore, (sess, entries, inter) =>
            this.enqueuePlaylistSelection(sess, entries, inter),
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
        const msg = `❌ 操作失敗：${(err as Error).message}`;
        if (interaction.deferred) {
          await interaction.editReply({ content: msg }).catch(() => undefined);
        } else if (interaction.replied) {
          await interaction.followUp({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => undefined);
        } else {
          await interaction.reply({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => undefined);
        }
      }
    }
  }

  private async enqueuePlaylistSelection(
    session: { guildId: string; userId: string; userName: string; voiceChannelId: string; playlist: { title: string; source: string } },
    entries: PlaylistEntry[],
    interaction: ButtonInteraction | StringSelectMenuInteraction,
  ): Promise<void> {
    const player = this.players.getOrCreate(session.guildId);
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

    await interaction.update({
      content: `✅ ${summary}（已排程背景預先緩存）`,
      embeds: [],
      components: [],
    });

    // If this picker lived inside the dedicated control channel as a normal message, clean it up after 6s
    const settings = this.db.getGuildSettings(session.guildId);
    if (
      settings.controlChannelId &&
      interaction.channelId === settings.controlChannelId &&
      !interaction.message.flags.has(MessageFlags.Ephemeral)
    ) {
      setTimeout(() => {
        interaction.message.delete().catch(() => undefined);
      }, 6000).unref?.();
    }
  }

  // ==================== Player Panel Buttons & Modal ====================

  private async handlePlayerButton(interaction: ButtonInteraction): Promise<void> {
    if (!interaction.guildId || !interaction.member) return;
    const guildId = interaction.guildId;
    const member = interaction.member as GuildMember;
    const action = interaction.customId.replace('player:', '');

    if (action === 'manage_queue') {
      await openEphemeralQueueManager(interaction, this.players);
      return;
    }

    if (action === 'add_modal') {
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

    const permErr = this.checkControlPermission(member, guildId);
    if (permErr) {
      await interaction.reply({ content: permErr, flags: MessageFlags.Ephemeral });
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
    const analysis = analyzeInputUrl(query);

    // Handle &list= or playlist URLs with interactive track picker!
    if (analysis.isPlaylist) {
      const playlist = await this.ytdlp.inspectPlaylist(query);
      if (playlist.entries.length === 0) {
        await interaction.editReply({ content: '❌ 此合輯連結中找不到任何可播放的曲目。' });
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

    const track = await this.ytdlp.resolveSingleTrack(query, {
      id: interaction.user.id,
      name: actorName,
    });
    const player = this.players.getOrCreate(guildId);
    const { added } = player.enqueue([track], playNext);

    if (added.length === 0) {
      await interaction.editReply({ content: '⚠️ 佇列已達上限，無法新增曲目。' });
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
      await interaction.reply({ content: '⚠️ 搜尋選單已過期，請重新搜尋。', flags: MessageFlags.Ephemeral });
      return;
    }
    if (interaction.user.id !== sess.userId) {
      await interaction.reply({ content: '⚠️ 只有發起搜尋的使用者可以選擇。', flags: MessageFlags.Ephemeral });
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
    const tracks = playlistEntriesToTracks(chosen, { id: interaction.user.id, name: actorName }, 'youtube');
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

    await interaction.update({ content: `✅ ${summary}`, embeds: [], components: [] });
  }

  // ==================== Slash Commands ====================

  private async handleSlashCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!interaction.guildId || !interaction.member) {
      await interaction.reply({ content: '❌ 此指令僅限在伺服器中使用。', flags: MessageFlags.Ephemeral });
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
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const voiceChannel = await this.ensureUserVoiceAndJoin(member, guildId);
        const results = await this.ytdlp.searchTracks(query, 10);
        if (results.length === 0) {
          await interaction.editReply({ content: '❌ 找不到相關歌曲。' });
          return;
        }
        const sessionId = crypto.randomBytes(6).toString('hex');
        this.searchSessions.set(sessionId, {
          userId: interaction.user.id,
          guildId,
          voiceChannelId: voiceChannel.id,
          entries: results,
          createdAt: Date.now(),
        });

        const select = new StringSelectMenuBuilder()
          .setCustomId(`searchpick:${sessionId}`)
          .setPlaceholder('選擇要加入佇列的歌曲（可複選）...')
          .setMinValues(1)
          .setMaxValues(results.length)
          .addOptions(
            results.map((r, i) =>
              new StringSelectMenuOptionBuilder()
                .setLabel(truncate(`${i + 1}. ${r.title}`, 98))
                .setDescription(truncate(`${r.author} • ${formatDuration(r.durationSec)}`, 98))
                .setValue(String(i)),
            ),
          );

        await interaction.editReply({
          content: `🔎 「**${truncate(query, 60)}**」的搜尋結果：`,
          components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select)],
        });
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
        const permErr = this.checkControlPermission(member, guildId);
        if (permErr) {
          await interaction.reply({ content: permErr, flags: MessageFlags.Ephemeral });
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
        const permErr = this.checkControlPermission(member, guildId);
        if (permErr) {
          await interaction.reply({ content: permErr, flags: MessageFlags.Ephemeral });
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
        const permErr = this.checkControlPermission(member, guildId);
        if (permErr) {
          await interaction.reply({ content: permErr, flags: MessageFlags.Ephemeral });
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
        const permErr = this.checkControlPermission(member, guildId);
        if (permErr) {
          await interaction.reply({ content: permErr, flags: MessageFlags.Ephemeral });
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
        const permErr = this.checkControlPermission(member, guildId);
        if (permErr) {
          await interaction.reply({ content: permErr, flags: MessageFlags.Ephemeral });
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
        const permErr = this.checkControlPermission(member, guildId);
        if (permErr) {
          await interaction.reply({ content: permErr, flags: MessageFlags.Ephemeral });
          return;
        }
        player.stop();
        await this.actionLogs.log({ guildId, actorId: interaction.user.id, actorName, source: 'discord', action: '停止播放', details: '已停止播放並清空佇列' });
        await this.actionLogs.replyFeedback(interaction, guildId, '⏹️ 已停止播放並清空佇列。');
        return;
      }

      case 'seek': {
        const permErr = this.checkControlPermission(member, guildId);
        if (permErr) {
          await interaction.reply({ content: permErr, flags: MessageFlags.Ephemeral });
          return;
        }
        const raw = interaction.options.getString('time', true);
        const sec = parseTimeToSeconds(raw);
        if (sec === null) {
          await interaction.reply({ content: '❌ 時間格式不正確，請輸入例如 `1:30` 或 `90`。', flags: MessageFlags.Ephemeral });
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
        const permErr = this.checkControlPermission(member, guildId);
        if (permErr) {
          await interaction.reply({ content: permErr, flags: MessageFlags.Ephemeral });
          return;
        }
        const vol = player.setVolume(interaction.options.getInteger('percent', true));
        await this.actionLogs.log({ guildId, actorId: interaction.user.id, actorName, source: 'discord', action: '調整音量', details: `音量設為 ${vol}%` });
        await this.actionLogs.replyFeedback(interaction, guildId, `🔊 音量已調整為 **${vol}%**`);
        return;
      }

      case 'loop': {
        const permErr = this.checkControlPermission(member, guildId);
        if (permErr) {
          await interaction.reply({ content: permErr, flags: MessageFlags.Ephemeral });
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
        const permErr = this.checkControlPermission(member, guildId);
        if (permErr) {
          await interaction.reply({ content: permErr, flags: MessageFlags.Ephemeral });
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
        await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
        return;
      }

      case 'queue': {
        const snap = player.getSnapshot();
        const lines =
          snap.queue.length === 0
            ? '*目前待播佇列為空*'
            : snap.queue
                .slice(0, 15)
                .map((q, i) => `\`${i + 1}.\` ${q.cacheState === 'cached' ? '💾' : '🎵'} [${truncate(q.title, 55)}](${q.url}) \`[${formatDuration(q.durationSec)}]\``)
                .join('\n') + (snap.queue.length > 15 ? `\n*...共 ${snap.queue.length} 首曲目*` : '');

        const embed = new EmbedBuilder()
          .setColor(0x6366f1)
          .setTitle(`📜 待播佇列 (${snap.queue.length} 首)`)
          .setDescription(
            `${snap.currentTrack ? `**正在播放**：[${truncate(snap.currentTrack.title, 65)}](${snap.currentTrack.url})\n\n` : ''}${lines}`,
          );

        const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId('player:manage_queue')
            .setEmoji('🗂️')
            .setLabel('管理佇列（僅自己可見移除選單）')
            .setStyle(ButtonStyle.Primary),
        );

        await interaction.reply({ embeds: [embed], components: [row] });
        return;
      }

      case 'remove': {
        const permErr = this.checkControlPermission(member, guildId);
        if (permErr) {
          await interaction.reply({ content: permErr, flags: MessageFlags.Ephemeral });
          return;
        }
        const index = interaction.options.getInteger('index', true) - 1;
        const removed = player.removeTracksByIndices([index]);
        if (removed.length === 0) {
          await interaction.reply({ content: '⚠️ 找不到該序號的曲目。', flags: MessageFlags.Ephemeral });
          return;
        }
        const msg = `🗑️ 已移除第 ${index + 1} 首：**${truncate(removed[0].title, 60)}**`;
        await this.actionLogs.log({ guildId, actorId: interaction.user.id, actorName, source: 'discord', action: '移除佇列曲目', details: msg });
        await this.actionLogs.replyFeedback(interaction, guildId, msg);
        return;
      }

      case 'move': {
        const permErr = this.checkControlPermission(member, guildId);
        if (permErr) {
          await interaction.reply({ content: permErr, flags: MessageFlags.Ephemeral });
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
        const permErr = this.checkControlPermission(member, guildId);
        if (permErr) {
          await interaction.reply({ content: permErr, flags: MessageFlags.Ephemeral });
          return;
        }
        const count = player.clearQueue();
        await this.actionLogs.log({ guildId, actorId: interaction.user.id, actorName, source: 'discord', action: '清空佇列', details: `已清空 ${count} 首` });
        await this.actionLogs.replyFeedback(interaction, guildId, `🗑️ 已清空 ${count} 首待播曲目。`);
        return;
      }

      case 'cache': {
        const act = interaction.options.getString('action', true);
        if (act === 'status') {
          const stats = this.cache.getStats();
          const embed = new EmbedBuilder()
            .setColor(0x10b981)
            .setTitle('💾 音樂預先緩存狀態')
            .addFields(
              { name: '已使用空間', value: `${formatBytes(stats.totalBytes)} / ${formatBytes(stats.maxBytes)}`, inline: true },
              { name: '已緩存曲目數', value: `${stats.fileCount} 首`, inline: true },
              { name: '背景下載任務', value: `下載中 ${stats.activeDownloads} / 排隊 ${stats.pendingDownloads}`, inline: true },
            );
          await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
        } else {
          const res = this.cache.pruneUnused();
          await this.actionLogs.log({
            guildId,
            actorId: interaction.user.id,
            actorName,
            source: 'discord',
            action: '清理音樂緩存',
            details: `移除 ${res.removedCount} 筆未使用緩存，釋放 ${formatBytes(res.freedBytes)}`,
          });
          await interaction.reply({
            content: `🧹 已清理 **${res.removedCount}** 個未使用的緩存檔案，共釋放 **${formatBytes(res.freedBytes)}**。`,
            flags: MessageFlags.Ephemeral,
          });
        }
        return;
      }

      case 'setup-channel': {
        const target = interaction.options.getChannel('channel') ?? interaction.channel;
        if (!target || target.type !== ChannelType.GuildText) {
          await interaction.reply({ content: '❌ 請選擇一個文字頻道。', flags: MessageFlags.Ephemeral });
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
        await interaction.editReply({
          content: `✅ 已於 <#${target.id}> 部署常駐「播放狀態控制面板」！使用者可直接於該頻道底部輸入欄貼上連結點歌。`,
        });
        return;
      }

      case 'settings': {
        await this.handleSettingsCommand(interaction, guildId, actorName);
        return;
      }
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
      const embed = new EmbedBuilder()
        .setColor(0x6366f1)
        .setTitle('⚙️ 伺服器音樂機器人設定')
        .addFields(
          {
            name: '📺 播放控制與紀錄頻道',
            value: [
              `控制頻道：${s.controlChannelId ? `<#${s.controlChannelId}>` : '未設定'}`,
              `控制頻道直接貼連結點歌：${s.controlChannelDirectRequest ? '開啟' : '關閉'}`,
              `操作回饋模式：\`${s.actionReplyMode}\`（自刪 ${s.actionReplyDeleteSec}s）`,
              `操作紀錄頻道：${s.logChannelId ? `<#${s.logChannelId}>` : '未設定'}（${s.logEnabled ? '開啟' : '關閉'}）`,
            ].join('\n'),
          },
          {
            name: '🎚️ 音訊與無人退房設定',
            value: [
              `預設音量：**${s.defaultVolume}%**`,
              `標準化音量 (EBU R128)：**${s.normalizeVolume ? `開啟 (${s.normalizeTargetLufs} LUFS)` : '關閉'}**`,
              `無人自動退出時間：**${s.emptyChannelTimeoutSec === 0 ? '永不退出' : `${s.emptyChannelTimeoutSec} 秒`}**`,
              `有人回房自動續播：**${s.autoResumeOnRejoin ? '開啟' : '關閉'}**`,
              `DJ 身分組：${s.djRoleId ? `<@&${s.djRoleId}>` : '無限制'}`,
            ].join('\n'),
          },
          {
            name: '📡 RPC 播放狀態顯示',
            value: [
              `Bot 活動狀態（全域）：**${g.rpcPresenceEnabled ? `開啟 (${g.rpcActivityType})` : '關閉'}**`,
              `語音頻道狀態列：**${s.voiceStatusEnabled ? `開啟 (\`${s.voiceStatusTemplate}\`)` : '關閉'}**`,
            ].join('\n'),
          },
        );
      await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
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

      if (norm !== null) patch.normalizeVolume = norm;
      if (lufs !== null) patch.normalizeTargetLufs = lufs;
      if (defVol !== null) patch.defaultVolume = defVol;
      if (emptySec !== null) patch.emptyChannelTimeoutSec = emptySec;
      if (autoResume !== null) patch.autoResumeOnRejoin = autoResume;
      if (djRole) patch.djRoleId = djRole.id;
      if (clearDj) patch.djRoleId = null;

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
      await interaction.reply({
        content: `✅ 已更新播放設定！${normChanged ? '（標準化音量設定已套用至音訊管線）' : ''}`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (sub === 'channels') {
      const patch: Record<string, unknown> = {};
      const replyMode = interaction.options.getString('reply_mode') as ActionReplyMode | null;
      const deleteSec = interaction.options.getInteger('reply_delete_sec');
      const logChannel = interaction.options.getChannel('log_channel');
      const logEnabled = interaction.options.getBoolean('log_enabled');
      const directReq = interaction.options.getBoolean('control_direct_request');

      if (replyMode !== null) patch.actionReplyMode = replyMode;
      if (deleteSec !== null) patch.actionReplyDeleteSec = deleteSec;
      if (logChannel) patch.logChannelId = logChannel.id;
      if (logEnabled !== null) patch.logEnabled = logEnabled;
      if (directReq !== null) patch.controlChannelDirectRequest = directReq;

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
      await interaction.reply({ content: '✅ 已更新頻道與操作紀錄設定！', flags: MessageFlags.Ephemeral });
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
      await interaction.reply({ content: '✅ 已更新 RPC 播放狀態顯示設定！', flags: MessageFlags.Ephemeral });
    }
  }
}
