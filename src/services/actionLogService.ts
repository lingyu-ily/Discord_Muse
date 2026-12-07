import { EventEmitter } from 'node:events';
import type {
  ButtonInteraction,
  ChatInputCommandInteraction,
  Client,
  ModalSubmitInteraction,
  StringSelectMenuInteraction,
  TextBasedChannel,
} from 'discord.js';
import type { AppDatabase } from '../db/repositories.js';
import { buildV2NoticePayload, toEphemeralV2 } from '../discord/v2Components.js';
import { buildActionLogPayload } from '../discord/views.js';
import type { ActionLogEntry, ActionSource } from '../types/music.js';

export type ReplyableInteraction =
  | ChatInputCommandInteraction
  | ButtonInteraction
  | ModalSubmitInteraction
  | StringSelectMenuInteraction;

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

      const payload = buildActionLogPayload(entry);
      await (channel as TextBasedChannel & { send: Function }).send(payload);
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
    const v2 = buildV2NoticePayload(message);
    const ephemeralV2 = toEphemeralV2(v2);

    try {
      if (mode === 'silent') {
        if (!interaction.replied && !interaction.deferred) {
          if ('deferUpdate' in interaction && typeof interaction.deferUpdate === 'function') {
            await interaction.deferUpdate();
          } else {
            await interaction.reply(ephemeralV2);
          }
        } else if (interaction.deferred) {
          await interaction.deleteReply().catch(() => undefined);
        }
        return;
      }

      const isEphemeral = mode === 'ephemeral';
      const payload = isEphemeral ? ephemeralV2 : v2;

      if (interaction.deferred) {
        const msg = await interaction.editReply(v2);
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
