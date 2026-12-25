import type { ActionLogEntry } from '../types/music.js';
import { parseInternalGuildId, type PlatformId } from './guildKey.js';

export interface PlatformGuildSummary {
  id: string;
  platform: PlatformId;
  rawGuildId: string;
  name: string;
  iconUrl: string | null;
  memberCount: number;
  status: 'idle' | 'buffering' | 'playing' | 'paused';
  voiceChannelId: string | null;
  voiceChannelName: string | null;
  currentTrackTitle: string | null;
  queueLength: number;
  textChannels: Array<{ id: string; name: string }>;
  voiceChannels: Array<{ id: string; name: string; memberCount: number }>;
  roles: Array<{ id: string; name: string }>;
}

export interface PlatformStatusInfo {
  platform: PlatformId;
  enabled: boolean;
  ready: boolean;
  tag: string | null;
  avatarUrl: string | null;
  guildCount: number;
}

export interface PlatformBotAdapter {
  readonly platform: PlatformId;
  isEnabled(): boolean;
  isReady(): boolean;
  getStatus(): PlatformStatusInfo;
  start(): Promise<void>;
  stop(): Promise<void>;
  listGuildSummaries(): PlatformGuildSummary[];
  joinVoiceChannelById(
    internalGuildId: string,
    voiceChannelId: string,
  ): Promise<{ channelName: string }>;
  deployControlPanel(internalGuildId: string, channelId: string): Promise<{ messageId: string }>;
  scheduleControlPanelRefresh(internalGuildId: string, delayMs?: number): void;
  refreshPresence(): void;
  sendLogMessage(internalGuildId: string, channelId: string, entry: ActionLogEntry): Promise<void>;
}

export class BotRegistry {
  private readonly adapters = new Map<PlatformId, PlatformBotAdapter>();

  register(adapter: PlatformBotAdapter): void {
    this.adapters.set(adapter.platform, adapter);
  }

  getAdapter(platform: PlatformId): PlatformBotAdapter | undefined {
    return this.adapters.get(platform);
  }

  getAdapterForGuild(internalGuildId: string): PlatformBotAdapter | undefined {
    const { platform } = parseInternalGuildId(internalGuildId);
    return this.adapters.get(platform);
  }

  isPlatformReady(platform: PlatformId): boolean {
    return this.adapters.get(platform)?.isReady() ?? false;
  }

  isAnyReady(): boolean {
    for (const adapter of this.adapters.values()) {
      if (adapter.isReady()) return true;
    }
    return false;
  }

  getPlatformStatuses(): PlatformStatusInfo[] {
    return [...this.adapters.values()].map((a) => a.getStatus());
  }

  getPrimaryBotIdentity(): { ready: boolean; tag: string | null; avatarUrl: string | null } {
    const statuses = this.getPlatformStatuses();
    const firstReady = statuses.find((s) => s.ready);
    if (firstReady) {
      return {
        ready: true,
        tag: firstReady.tag,
        avatarUrl: firstReady.avatarUrl,
      };
    }
    const firstEnabled = statuses.find((s) => s.enabled);
    return {
      ready: false,
      tag: firstEnabled?.tag ?? null,
      avatarUrl: firstEnabled?.avatarUrl ?? null,
    };
  }

  async startAll(): Promise<void> {
    const enabledAdapters = [...this.adapters.values()].filter((a) => a.isEnabled());
    if (enabledAdapters.length === 0) {
      console.warn('[System] 未設定 DISCORD_TOKEN 或 FLUXER_TOKEN，將僅啟動網頁後台模式。');
      return;
    }

    await Promise.all(
      enabledAdapters.map(async (adapter) => {
        try {
          await adapter.start();
        } catch (err) {
          console.error(
            `[${adapter.platform.toUpperCase()}] 機器人啟動失敗:`,
            (err as Error).message,
          );
        }
      }),
    );
  }

  async stopAll(): Promise<void> {
    await Promise.all(
      [...this.adapters.values()].map(async (adapter) => {
        try {
          await adapter.stop();
        } catch (err) {
          console.warn(
            `[${adapter.platform.toUpperCase()}] 關閉過程發生錯誤:`,
            (err as Error).message,
          );
        }
      }),
    );
  }

  listGuildSummaries(): PlatformGuildSummary[] {
    const all: PlatformGuildSummary[] = [];
    for (const adapter of this.adapters.values()) {
      if (!adapter.isReady()) continue;
      all.push(...adapter.listGuildSummaries());
    }
    return all;
  }

  async joinVoiceChannelById(
    internalGuildId: string,
    voiceChannelId: string,
  ): Promise<{ channelName: string }> {
    const adapter = this.getAdapterForGuild(internalGuildId);
    if (!adapter || !adapter.isReady()) {
      const { platform } = parseInternalGuildId(internalGuildId);
      throw new Error(`${platform === 'fluxer' ? 'Fluxer' : 'Discord'} 機器人尚未連線。`);
    }
    return adapter.joinVoiceChannelById(internalGuildId, voiceChannelId);
  }

  async deployControlPanel(
    internalGuildId: string,
    channelId: string,
  ): Promise<{ messageId: string }> {
    const adapter = this.getAdapterForGuild(internalGuildId);
    if (!adapter || !adapter.isReady()) {
      const { platform } = parseInternalGuildId(internalGuildId);
      throw new Error(`${platform === 'fluxer' ? 'Fluxer' : 'Discord'} 機器人尚未連線。`);
    }
    return adapter.deployControlPanel(internalGuildId, channelId);
  }

  scheduleControlPanelRefresh(internalGuildId: string, delayMs = 300): void {
    const adapter = this.getAdapterForGuild(internalGuildId);
    adapter?.scheduleControlPanelRefresh(internalGuildId, delayMs);
  }

  refreshAllPresences(): void {
    for (const adapter of this.adapters.values()) {
      adapter.refreshPresence();
    }
  }

  async sendLogMessage(
    internalGuildId: string,
    channelId: string,
    entry: ActionLogEntry,
  ): Promise<void> {
    const adapter = this.getAdapterForGuild(internalGuildId);
    if (!adapter || !adapter.isReady()) return;
    await adapter.sendLogMessage(internalGuildId, channelId, entry);
  }
}
