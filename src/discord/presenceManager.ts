import { ActivityType, type Client } from 'discord.js';
import type { PlayerManager } from '../audio/playerManager.js';
import type { AppDatabase } from '../db/repositories.js';
import type { GuildPlayerSnapshot, RpcActivityType } from '../types/music.js';
import { interpolateTemplate, truncate } from '../utils/format.js';

const ACTIVITY_TYPE_MAP: Record<RpcActivityType, ActivityType> = {
  Listening: ActivityType.Listening,
  Playing: ActivityType.Playing,
  Watching: ActivityType.Watching,
  Custom: ActivityType.Custom,
};

export class PresenceManager {
  private client: Client | null = null;
  private lastPresenceSignature = '';
  private readonly voiceStatusCache = new Map<string, string>();
  private readonly voiceStatusTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly db: AppDatabase,
    private readonly players: PlayerManager,
  ) {
    this.players.on('stateUpdate', (snap: GuildPlayerSnapshot) => {
      this.refreshBotPresence();
      this.scheduleVoiceChannelStatus(snap);
    });

    this.players.on('voiceChannelLeft', ({ channelId }: { guildId: string; channelId: string }) => {
      void this.clearVoiceChannelStatus(channelId);
    });
  }

  attachClient(client: Client): void {
    this.client = client;
    this.refreshBotPresence();
  }

  refreshAll(): void {
    this.lastPresenceSignature = '';
    this.refreshBotPresence();
    for (const snap of this.players.listSnapshots()) {
      this.scheduleVoiceChannelStatus(snap);
    }
  }

  refreshBotPresence(): void {
    if (!this.client?.user) return;
    const global = this.db.getGlobalSettings();

    if (!global.rpcPresenceEnabled) {
      if (this.lastPresenceSignature !== '__OFF__') {
        this.client.user.setPresence({ activities: [], status: 'online' });
        this.lastPresenceSignature = '__OFF__';
      }
      return;
    }

    const activeSnapshots = this.players
      .listSnapshots()
      .filter((s) => s.currentTrack && (s.status === 'playing' || s.status === 'buffering'));

    let text: string;
    let actType = ACTIVITY_TYPE_MAP[global.rpcActivityType] ?? ActivityType.Listening;

    if (activeSnapshots.length > 0) {
      // Pick the most recently updated playing guild
      activeSnapshots.sort((a, b) => b.updatedAt - a.updatedAt);
      const primary = activeSnapshots[0];
      const track = primary.currentTrack!;
      const guildName = this.client.guilds.cache.get(primary.guildId)?.name ?? primary.guildId;
      text = interpolateTemplate(global.rpcTemplate, {
        title: track.title,
        author: track.author,
        guild: guildName,
        count: activeSnapshots.length,
      }).trim();
    } else {
      text = global.rpcIdleText.trim();
      if (!text) {
        if (this.lastPresenceSignature !== '__EMPTY__') {
          this.client.user.setPresence({ activities: [], status: 'online' });
          this.lastPresenceSignature = '__EMPTY__';
        }
        return;
      }
      actType = ActivityType.Listening;
    }

    const safeText = truncate(text, 128);
    const sig = `${actType}:${safeText}`;
    if (sig === this.lastPresenceSignature) return;

    this.lastPresenceSignature = sig;
    this.client.user.setPresence({
      status: 'online',
      activities: [
        actType === ActivityType.Custom
          ? { name: safeText, state: safeText, type: ActivityType.Custom }
          : { name: safeText, type: actType },
      ],
    });
  }

  private scheduleVoiceChannelStatus(snap: GuildPlayerSnapshot): void {
    if (!this.client || !snap.voiceChannelId) return;
    const channelId = snap.voiceChannelId;

    const existingTimer = this.voiceStatusTimers.get(channelId);
    if (existingTimer) clearTimeout(existingTimer);

    const timer = setTimeout(() => {
      this.voiceStatusTimers.delete(channelId);
      void this.applyVoiceChannelStatus(snap);
    }, 1200);
    timer.unref?.();
    this.voiceStatusTimers.set(channelId, timer);
  }

  private async applyVoiceChannelStatus(snap: GuildPlayerSnapshot): Promise<void> {
    if (!this.client || !snap.voiceChannelId) return;
    const settings = this.db.getGuildSettings(snap.guildId);
    const channelId = snap.voiceChannelId;

    let desiredStatus = '';
    if (settings.voiceStatusEnabled && snap.currentTrack) {
      if (snap.status === 'paused') {
        desiredStatus = truncate(`⏸️ ${snap.currentTrack.title}`, 500);
      } else {
        desiredStatus = truncate(
          interpolateTemplate(settings.voiceStatusTemplate, {
            title: snap.currentTrack.title,
            author: snap.currentTrack.author,
          }).trim(),
          500,
        );
      }
    }

    await this.putVoiceChannelStatus(channelId, desiredStatus);
  }

  async clearVoiceChannelStatus(channelId: string): Promise<void> {
    const existingTimer = this.voiceStatusTimers.get(channelId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.voiceStatusTimers.delete(channelId);
    }
    await this.putVoiceChannelStatus(channelId, '');
  }

  private async putVoiceChannelStatus(channelId: string, statusText: string): Promise<void> {
    if (!this.client) return;
    if (this.voiceStatusCache.get(channelId) === statusText) return;

    try {
      await this.client.rest.put(`/channels/${channelId}/voice-status`, {
        body: { status: statusText },
      });
      this.voiceStatusCache.set(channelId, statusText);
    } catch (err) {
      // Silently ignore missing permission (403) or deleted channel (404)
      const code = (err as { status?: number })?.status;
      if (code !== 403 && code !== 404) {
        console.warn(`[PresenceManager] 更新語音頻道狀態失敗 (${channelId}):`, (err as Error).message);
      }
    }
  }
}
