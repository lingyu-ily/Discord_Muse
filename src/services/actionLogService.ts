import { EventEmitter } from 'node:events';
import { MessageFlags } from 'discord.js';
import type {
  ButtonInteraction,
  ChatInputCommandInteraction,
  Client,
  ModalSubmitInteraction,
  StringSelectMenuInteraction,
  TextBasedChannel,
} from 'discord.js';
import type { AppDatabase } from '../db/repositories.js';
import {
  buildV2NoticePayload,
  createTextDisplay,
  toEphemeralV2,
  type V2MessagePayload,
  type V2NoticeTone,
} from '../discord/v2Components.js';
import { buildActionLogPayload } from '../discord/views.js';
import type { ActionLogEntry, ActionReplyMode, ActionSource } from '../types/music.js';

export type ReplyableInteraction =
  | ChatInputCommandInteraction
  | ButtonInteraction
  | ModalSubmitInteraction
  | StringSelectMenuInteraction;

export type ChannelLogSender = (
  guildId: string,
  channelId: string,
  entry: ActionLogEntry,
) => Promise<void>;

export class ActionLogService extends EventEmitter {
  private discordClient: Client | null = null;
  private channelLogSender: ChannelLogSender | null = null;

  constructor(private readonly db: AppDatabase) {
    super();
  }

  attachDiscordClient(client: Client): void {
    this.discordClient = client;
  }

  setChannelLogSender(sender: ChannelLogSender | null): void {
    this.channelLogSender = sender;
  }

  async log(input: {
    guildId: string;
    actorId: string;
    actorName: string;
    source: ActionSource;
    action: string;
    details: string;
  }): Promise<ActionLogEntry> {
    const entry = this.db.insertActionLog({
      ...input,
      createdAt: Date.now(),
    });

    this.emit('log', entry);

    // Optionally mirror log to configured Discord / Fluxer log channel
    const settings = this.db.getGuildSettings(input.guildId);
    if (settings.logEnabled && settings.logChannelId && settings.logSources.includes(input.source)) {
      if (this.channelLogSender) {
        void this.channelLogSender(input.guildId, settings.logChannelId, entry).catch((err) => {
          console.warn(
            `[ActionLogService] 無法傳送紀錄至頻道 ${settings.logChannelId}:`,
            (err as Error).message,
          );
        });
      } else if (this.discordClient) {
        void this.sendToDiscordLogChannel(settings.logChannelId, entry);
      }
    }

    return entry;
  }

  private async sendToDiscordLogChannel(channelId: string, entry: ActionLogEntry): Promise<void> {
    if (!this.discordClient) return;
    try {
      const channel = await this.discordClient.channels.fetch(channelId);
      if (!channel || !channel.isTextBased() || !('send' in channel)) return;

      const payload = buildActionLogPayload(entry);
      await (channel as TextBasedChannel & { send: Function }).send(payload);
    } catch (err) {
      console.warn(`[ActionLogService] 無法傳送紀錄至頻道 ${channelId}:`, (err as Error).message);
    }
  }

  private scheduleNoticeDeletion(
    interaction: ReplyableInteraction,
    target: string,
    ephemeral: boolean,
    publicAutoDelete: boolean,
    notice: V2MessagePayload,
  ): void {
    if (!interaction.guildId || (!ephemeral && !publicAutoDelete)) return;
    const settings = this.db.getGuildSettings(interaction.guildId);
    if (ephemeral && !settings.ephemeralAutoDeleteEnabled) return;
    const seconds = ephemeral ? settings.ephemeralDeleteSec : settings.actionReplyDeleteSec;
    const deleteAtMs = Date.now() + seconds * 1000;
    setTimeout(() => {
      void interaction.webhook.deleteMessage(target).catch(() => undefined);
    }, deleteAtMs - Date.now()).unref?.();

    const timestamp = Math.floor(deleteAtMs / 1000);
    notice.components[0].addTextDisplayComponents(createTextDisplay(`-# 自動刪除：<t:${timestamp}:R>`));
    void interaction.webhook.editMessage(target, notice).catch(() => undefined);
  }

  async replyNotice(
    interaction: ReplyableInteraction,
    message: string,
    tone?: V2NoticeTone,
    mode: Exclude<ActionReplyMode, 'silent'> = 'ephemeral',
  ): Promise<void> {
    const notice = buildV2NoticePayload(message, tone);
    const payload = mode === 'ephemeral' ? toEphemeralV2(notice) : notice;
    const publicAutoDelete = mode === 'channel_autodelete';

    let target = '@original';
    let ephemeral: boolean;
    if (interaction.replied) {
      const sent = await interaction.followUp(payload);
      target = sent.id;
      ephemeral = sent.flags.has(MessageFlags.Ephemeral);
    } else if (interaction.deferred) {
      const sent = await interaction.editReply(notice);
      ephemeral = sent.flags.has(MessageFlags.Ephemeral);
    } else {
      await interaction.reply(payload);
      ephemeral = interaction.ephemeral === true;
    }
    this.scheduleNoticeDeletion(interaction, target, ephemeral, publicAutoDelete, notice);
  }

  async updateNotice(
    interaction: ButtonInteraction | StringSelectMenuInteraction,
    message: string,
    tone: V2NoticeTone,
  ): Promise<void> {
    const notice = buildV2NoticePayload(message, tone);
    await interaction.update(notice);
    const ephemeral = interaction.message.flags.has(MessageFlags.Ephemeral);
    this.scheduleNoticeDeletion(interaction, '@original', ephemeral, false, notice);
  }

  /**
   * Sends an action feedback reply to a Discord interaction respecting the guild's
   * configured `actionReplyMode` (ephemeral / channel / channel_autodelete / silent).
   */
  async replyFeedback(
    interaction: ReplyableInteraction,
    guildId: string,
    message: string,
    options: { forceEphemeral?: boolean } = {},
  ): Promise<void> {
    const settings = this.db.getGuildSettings(guildId);
    const mode = options.forceEphemeral ? 'ephemeral' : settings.actionReplyMode;

    try {
      if (mode === 'silent') {
        if (!interaction.replied && !interaction.deferred) {
          if ('deferUpdate' in interaction && typeof interaction.deferUpdate === 'function') {
            await interaction.deferUpdate();
          } else {
            await this.replyNotice(interaction, message);
          }
        } else if (interaction.deferred) {
          await interaction.deleteReply().catch(() => undefined);
        }
        return;
      }

      await this.replyNotice(interaction, message, undefined, mode);
    } catch (err) {
      console.warn('[ActionLogService] 回覆互動失敗:', (err as Error).message);
    }
  }
}
