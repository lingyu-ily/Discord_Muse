import { EventEmitter } from 'node:events';
import {
  EmbedBuilder,
  MessageFlags,
  type ChatInputCommandInteraction,
  type ButtonInteraction,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
  type Client,
  type TextBasedChannel,
} from 'discord.js';
import type { AppDatabase } from '../db/repositories.js';
import type { ActionLogEntry, ActionSource } from '../types/music.js';

export type ReplyableInteraction =
  | ChatInputCommandInteraction
  | ButtonInteraction
  | ModalSubmitInteraction
  | StringSelectMenuInteraction;

const SOURCE_BADGES: Record<ActionSource, { label: string; color: number }> = {
  discord: { label: 'Discord', color: 0x5865f2 },
  web: { label: '網頁後台', color: 0x10b981 },
  system: { label: '系統', color: 0xf59e0b },
};

export class ActionLogService extends EventEmitter {
  private discordClient: Client | null = null;

  constructor(private readonly db: AppDatabase) {
    super();
  }

  attachDiscordClient(client: Client): void {
    this.discordClient = client;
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

    // Optionally mirror log to configured Discord log channel
    const settings = this.db.getGuildSettings(input.guildId);
    if (
      this.discordClient &&
      settings.logEnabled &&
      settings.logChannelId &&
      settings.logSources.includes(input.source)
    ) {
      void this.sendToDiscordLogChannel(settings.logChannelId, entry);
    }

    return entry;
  }

  private async sendToDiscordLogChannel(channelId: string, entry: ActionLogEntry): Promise<void> {
    if (!this.discordClient) return;
    try {
      const channel = await this.discordClient.channels.fetch(channelId);
      if (!channel || !channel.isTextBased() || !('send' in channel)) return;

      const badge = SOURCE_BADGES[entry.source];
      const embed = new EmbedBuilder()
        .setColor(badge.color)
        .setAuthor({ name: `[${badge.label}] ${entry.actorName}` })
        .setDescription(`**${entry.action}**\n${entry.details}`)
        .setTimestamp(entry.createdAt);

      await (channel as TextBasedChannel & { send: Function }).send({ embeds: [embed] });
    } catch (err) {
      console.warn(`[ActionLogService] 無法傳送紀錄至頻道 ${channelId}:`, (err as Error).message);
    }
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
            await interaction.reply({ content: message, flags: MessageFlags.Ephemeral });
          }
        } else if (interaction.deferred) {
          await interaction.deleteReply().catch(() => undefined);
        }
        return;
      }

      const isEphemeral = mode === 'ephemeral';
      const payload = isEphemeral
        ? { content: message, flags: MessageFlags.Ephemeral as const }
        : { content: message };

      if (interaction.deferred) {
        const msg = await interaction.editReply({ content: message });
        if (mode === 'channel_autodelete' && !isEphemeral) {
          setTimeout(() => {
            msg.delete().catch(() => undefined);
          }, settings.actionReplyDeleteSec * 1000).unref?.();
        }
      } else if (interaction.replied) {
        const msg = await interaction.followUp(payload);
        if (mode === 'channel_autodelete' && !isEphemeral) {
          setTimeout(() => {
            msg.delete().catch(() => undefined);
          }, settings.actionReplyDeleteSec * 1000).unref?.();
        }
      } else {
        await interaction.reply(payload);
        if (mode === 'channel_autodelete' && !isEphemeral) {
          setTimeout(() => {
            interaction.deleteReply().catch(() => undefined);
          }, settings.actionReplyDeleteSec * 1000).unref?.();
        }
      }
    } catch (err) {
      console.warn('[ActionLogService] 回覆互動失敗:', (err as Error).message);
    }
  }
}
