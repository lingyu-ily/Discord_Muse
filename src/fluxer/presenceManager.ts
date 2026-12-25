import type { Client, PresenceUpdateOptions } from '@fluxerjs/core';
import type { PlayerManager } from '../audio/playerManager.js';
import type { AppDatabase } from '../db/repositories.js';
import { isFluxerGuildId, parseInternalGuildId } from '../platform/guildKey.js';
import type { GuildPlayerSnapshot, RpcActivityType } from '../types/music.js';
import { interpolateTemplate, truncate } from '../utils/format.js';

const FLUXER_ACTIVITY_TYPE_MAP: Record<RpcActivityType, number> = {
  Playing: 0,
  Listening: 2,
  Watching: 3,
  Custom: 4,
};

export interface FluxerPresenceManagerOptions {
  presenceDebounceMs?: number;
  presenceWindowMs?: number;
  presenceMaxPerWindow?: number;
}

const DEFAULT_OPTIONS: Required<FluxerPresenceManagerOptions> = {
  presenceDebounceMs: 500,
  presenceWindowMs: 60_000,
  presenceMaxPerWindow: 4,
};

export class FluxerPresenceManager {
  private client: Client | null = null;
  private prefix = '!';
  private readonly options: Required<FluxerPresenceManagerOptions>;

  private lastAppliedPresenceSig = '';
  private pendingPresenceSig: string | null = null;
  private presenceTimer: ReturnType<typeof setTimeout> | null = null;
  private presenceSentTimestamps: number[] = [];

  constructor(
    private readonly db: AppDatabase,
    private readonly players: PlayerManager,
    options: FluxerPresenceManagerOptions = {},
  ) {
    this.options = { ...DEFAULT_OPTIONS, ...options };

    this.players.on('stateUpdate', (snap: GuildPlayerSnapshot) => {
      if (!isFluxerGuildId(snap.guildId)) return;
      this.refreshBotPresence();
    });
  }

  attachClient(client: Client, prefix = '!'): void {
    this.client = client;
    this.prefix = prefix.trim() || '!';
    this.refreshBotPresence(true);
  }

  detachClient(): void {
    this.client = null;
    if (this.presenceTimer) {
      clearTimeout(this.presenceTimer);
      this.presenceTimer = null;
    }
    this.pendingPresenceSig = null;
  }

  refreshAll(): void {
    this.lastAppliedPresenceSig = '';
    this.pendingPresenceSig = null;
    this.refreshBotPresence(true);
  }

  private computeDesiredBotPresence(): { sig: string; payload: PresenceUpdateOptions } | null {
    if (!this.client?.user) return null;
    const global = this.db.getGlobalSettings();

    if (!global.rpcPresenceEnabled) {
      return {
        sig: '__OFF__',
        payload: { status: 'online', activities: [] },
      };
    }

    const activeSnapshots = this.players
      .listSnapshots()
      .filter(
        (s) =>
          isFluxerGuildId(s.guildId) &&
          s.currentTrack &&
          (s.status === 'playing' || s.status === 'buffering'),
      );

    let text: string;
    let actType = FLUXER_ACTIVITY_TYPE_MAP[global.rpcActivityType] ?? 2;

    if (activeSnapshots.length > 0) {
      activeSnapshots.sort((a, b) => b.updatedAt - a.updatedAt);
      const primary = activeSnapshots[0];
      const track = primary.currentTrack!;
      const { rawGuildId } = parseInternalGuildId(primary.guildId);
      const guildName = this.client.guilds.get(rawGuildId)?.name ?? rawGuildId;
      text = interpolateTemplate(global.rpcTemplate, {
        title: track.title,
        author: track.author,
        guild: guildName,
        count: activeSnapshots.length,
      }).trim();
    } else {
      text = global.rpcIdleText.trim().replace(/^\/play\b/i, `${this.prefix}play`);
      if (!text) {
        return {
          sig: '__EMPTY__',
          payload: { status: 'online', activities: [] },
        };
      }
      actType = 2; // Listening
    }

    const safeText = truncate(text, 128);
    const sig = `${actType}:${safeText}`;
    const payload: PresenceUpdateOptions =
      actType === 4
        ? {
            status: 'online',
            activities: [],
            customStatus: { text: safeText },
          }
        : {
            status: 'online',
            activities: [{ name: safeText, type: actType }],
          };
    return { sig, payload };
  }

  private getPresenceWindowWaitMs(now: number): number {
    const cutoff = now - this.options.presenceWindowMs;
    while (this.presenceSentTimestamps.length > 0 && this.presenceSentTimestamps[0] <= cutoff) {
      this.presenceSentTimestamps.shift();
    }
    if (this.presenceSentTimestamps.length >= this.options.presenceMaxPerWindow) {
      return Math.max(0, this.presenceSentTimestamps[0] + this.options.presenceWindowMs - now) + 50;
    }
    return 0;
  }

  refreshBotPresence(immediate = false): void {
    const desired = this.computeDesiredBotPresence();
    if (!desired) return;

    if (desired.sig === this.lastAppliedPresenceSig) {
      if (this.presenceTimer) {
        clearTimeout(this.presenceTimer);
        this.presenceTimer = null;
      }
      this.pendingPresenceSig = null;
      return;
    }

    if (!immediate && this.presenceTimer && this.pendingPresenceSig === desired.sig) {
      return;
    }

    const now = Date.now();
    const windowWaitMs = this.getPresenceWindowWaitMs(now);
    const delayMs = immediate ? windowWaitMs : Math.max(this.options.presenceDebounceMs, windowWaitMs);

    if (delayMs === 0) {
      if (this.presenceTimer) {
        clearTimeout(this.presenceTimer);
        this.presenceTimer = null;
      }
      this.pendingPresenceSig = null;
      this.applyBotPresenceNow(desired.sig, desired.payload, now);
      return;
    }

    if (this.presenceTimer) clearTimeout(this.presenceTimer);
    this.pendingPresenceSig = desired.sig;
    const timer = setTimeout(() => {
      this.presenceTimer = null;
      this.pendingPresenceSig = null;
      const latest = this.computeDesiredBotPresence();
      if (!latest || latest.sig === this.lastAppliedPresenceSig) return;
      const fireNow = Date.now();
      const remainingWait = this.getPresenceWindowWaitMs(fireNow);
      if (remainingWait > 0) {
        this.refreshBotPresence(true);
        return;
      }
      this.applyBotPresenceNow(latest.sig, latest.payload, fireNow);
    }, delayMs);
    timer.unref?.();
    this.presenceTimer = timer;
  }

  private applyBotPresenceNow(sig: string, payload: PresenceUpdateOptions, now: number): void {
    if (!this.client?.user) return;
    this.lastAppliedPresenceSig = sig;
    this.presenceSentTimestamps.push(now);
    try {
      this.client.user.setPresence(payload);
    } catch (err) {
      console.warn('[FluxerPresenceManager] 更新狀態失敗:', (err as Error).message);
    }
  }
}
