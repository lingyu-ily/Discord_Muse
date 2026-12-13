import { MessageFlags, type Client, type Message, type TextBasedChannel } from 'discord.js';
import type { PlayerManager } from '../audio/playerManager.js';
import type { AppDatabase } from '../db/repositories.js';
import type { GuildPlayerSnapshot } from '../types/music.js';
import { renderPlayerPanel } from './panelRenderer.js';

export class ControlPanelManager {
  private client: Client | null = null;
  private readonly updateTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lastRenderedAt = new Map<string, number>();

  constructor(
    private readonly db: AppDatabase,
    private readonly players: PlayerManager,
  ) {
    this.players.on('stateUpdate', (snap: GuildPlayerSnapshot) => {
      this.scheduleRefresh(snap.guildId, 350);
    });

    // Update control channel progress bar every 6 seconds while playing
    this.players.on('tick', (snap: GuildPlayerSnapshot) => {
      const last = this.lastRenderedAt.get(snap.guildId) ?? 0;
      if (Date.now() - last >= 6000) {
        this.scheduleRefresh(snap.guildId, 100);
      }
    });
  }

  attachClient(client: Client): void {
    this.client = client;
  }

  detachClient(): void {
    this.client = null;
    for (const timer of this.updateTimers.values()) clearTimeout(timer);
    this.updateTimers.clear();
    this.lastRenderedAt.clear();
  }

  scheduleRefresh(guildId: string, delayMs = 300): void {
    if (!this.client) return;
    const existing = this.updateTimers.get(guildId);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.updateTimers.delete(guildId);
      void this.refreshControlPanel(guildId);
    }, delayMs);
    timer.unref?.();
    this.updateTimers.set(guildId, timer);
  }

  async deployControlPanel(guildId: string, channelId: string): Promise<{ messageId: string }> {
    if (!this.client) throw new Error('Discord 尚未連線');
    const channel = await this.client.channels.fetch(channelId);
    if (!channel || !channel.isTextBased() || !('send' in channel)) {
      throw new Error('指定的頻道不是可發送訊息的文字頻道。');
    }

    const oldSettings = this.db.getGuildSettings(guildId);
    if (oldSettings.controlChannelId && oldSettings.controlMessageId) {
      try {
        const oldChannel = await this.client.channels.fetch(oldSettings.controlChannelId);
        if (oldChannel?.isTextBased() && 'messages' in oldChannel) {
          const oldMsg = await oldChannel.messages.fetch(oldSettings.controlMessageId);
          await oldMsg.delete();
        }
      } catch {
        // ignore if already deleted
      }
    }

    const settings = this.db.updateGuildSettings(guildId, {
      controlChannelId: channelId,
      controlMessageId: null,
    });
    const snap = this.players.getOrCreate(guildId).getSnapshot();
    const payload = renderPlayerPanel(snap, settings, { isControlChannel: true });

    const sent = (await (channel as TextBasedChannel & { send: Function }).send(payload)) as Message;
    this.db.updateGuildSettings(guildId, {
      controlChannelId: channelId,
      controlMessageId: sent.id,
    });
    this.lastRenderedAt.set(guildId, Date.now());
    return { messageId: sent.id };
  }

  async refreshControlPanel(guildId: string): Promise<void> {
    if (!this.client) return;
    const settings = this.db.getGuildSettings(guildId);
    if (!settings.controlChannelId) return;

    try {
      const channel = await this.client.channels.fetch(settings.controlChannelId);
      if (!channel || !channel.isTextBased() || !('messages' in channel) || !('send' in channel)) {
        return;
      }

      const snap = this.players.getOrCreate(guildId).getSnapshot();
      const payload = renderPlayerPanel(snap, settings, { isControlChannel: true });

      if (settings.controlMessageId) {
        let fetchedMsg: Message | null = null;
        try {
          fetchedMsg = await channel.messages.fetch(settings.controlMessageId);
          const isLegacyMessage = !fetchedMsg.flags.has(MessageFlags.IsComponentsV2);
          await fetchedMsg.edit(
            isLegacyMessage ? { content: null, embeds: [], ...payload } : payload,
          );
          if (settings.controlPanelRemoveReactions && fetchedMsg.reactions.cache.size > 0) {
            await fetchedMsg.reactions.removeAll().catch(() => undefined);
          }
          this.lastRenderedAt.set(guildId, Date.now());
          return;
        } catch {
          // Legacy embed conversion rejected or message missing -> delete old message if still present & recreate cleanly
          if (fetchedMsg) {
            await fetchedMsg.delete().catch(() => undefined);
          }
        }
      }

      const sent = (await (channel as TextBasedChannel & { send: Function }).send(payload)) as Message;
      this.db.updateGuildSettings(guildId, { controlMessageId: sent.id });
      this.lastRenderedAt.set(guildId, Date.now());
    } catch (err) {
      console.warn(`[ControlPanelManager] 更新控制面板失敗 (${guildId}):`, (err as Error).message);
    }
  }
}
