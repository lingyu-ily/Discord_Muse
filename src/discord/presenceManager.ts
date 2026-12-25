import { ActivityType, RESTEvents, type Client, type PresenceData, type RateLimitData } from 'discord.js';
import type { PlayerManager } from '../audio/playerManager.js';
import type { AppDatabase } from '../db/repositories.js';
import { isFluxerGuildId } from '../platform/guildKey.js';
import type { GuildPlayerSnapshot, GuildSettings, RpcActivityType } from '../types/music.js';
import { interpolateTemplate, truncate } from '../utils/format.js';

const ACTIVITY_TYPE_MAP: Record<RpcActivityType, ActivityType> = {
  Listening: ActivityType.Listening,
  Playing: ActivityType.Playing,
  Watching: ActivityType.Watching,
  Custom: ActivityType.Custom,
};

export interface PresenceManagerOptions {
  voiceDebounceMs?: number;
  voiceMaxWaitMs?: number;
  voiceMinIntervalMs?: number;
  voiceRetryBaseMs?: number;
  voiceRetryMaxMs?: number;
  presenceDebounceMs?: number;
  presenceWindowMs?: number;
  presenceMaxPerWindow?: number;
}

const DEFAULT_OPTIONS: Required<PresenceManagerOptions> = {
  voiceDebounceMs: 800,
  voiceMaxWaitMs: 2000,
  voiceMinIntervalMs: 1500,
  voiceRetryBaseMs: 2500,
  voiceRetryMaxMs: 30_000,
  presenceDebounceMs: 400,
  presenceWindowMs: 60_000,
  presenceMaxPerWindow: 4,
};

interface VoiceStatusChannelState {
  guildId: string | null;
  desiredStatus: string;
  hasDesired: boolean;
  appliedStatus: string | null;
  inFlight: boolean;
  dirty: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  firstPendingAt: number | null;
  nextAllowedAt: number;
  consecutiveFailures: number;
  generation: number;
}

function extractRetryAfterMs(err: unknown): number | null {
  const e = err as
    | {
        retryAfter?: number;
        timeToReset?: number;
        rawError?: { retry_after?: number };
        data?: { retry_after?: number };
      }
    | null
    | undefined;
  if (typeof e?.retryAfter === 'number' && Number.isFinite(e.retryAfter) && e.retryAfter > 0) {
    return e.retryAfter;
  }
  if (typeof e?.timeToReset === 'number' && Number.isFinite(e.timeToReset) && e.timeToReset > 0) {
    return e.timeToReset;
  }
  const sec = e?.rawError?.retry_after ?? e?.data?.retry_after;
  if (typeof sec === 'number' && Number.isFinite(sec) && sec > 0) {
    return Math.ceil(sec * 1000);
  }
  return null;
}

export class PresenceManager {
  private client: Client | null = null;
  private readonly options: Required<PresenceManagerOptions>;

  private lastAppliedPresenceSig = '';
  private pendingPresenceSig: string | null = null;
  private presenceTimer: ReturnType<typeof setTimeout> | null = null;
  private presenceSentTimestamps: number[] = [];

  private readonly voiceStates = new Map<string, VoiceStatusChannelState>();

  private readonly onRestRateLimited = (info: RateLimitData): void => {
    this.handleRateLimit(info);
  };

  constructor(
    private readonly db: AppDatabase,
    private readonly players: PlayerManager,
    options: PresenceManagerOptions = {},
  ) {
    this.options = { ...DEFAULT_OPTIONS, ...options };

    this.players.on('stateUpdate', (snap: GuildPlayerSnapshot) => {
      if (isFluxerGuildId(snap.guildId)) return;
      this.refreshBotPresence();
      this.scheduleVoiceChannelStatus(snap);
    });

    this.players.on('voiceChannelLeft', ({ guildId, channelId }: { guildId: string; channelId: string }) => {
      if (isFluxerGuildId(guildId)) return;
      void this.clearVoiceChannelStatus(channelId);
    });
  }

  attachClient(client: Client): void {
    if (this.client && this.client !== client) {
      this.client.rest?.off?.(RESTEvents.RateLimited, this.onRestRateLimited);
    }
    this.client = client;
    this.client.rest?.on?.(RESTEvents.RateLimited, this.onRestRateLimited);
    this.refreshBotPresence(true);
  }

  detachClient(): void {
    if (this.client) {
      this.client.rest?.off?.(RESTEvents.RateLimited, this.onRestRateLimited);
    }
    this.client = null;
    if (this.presenceTimer) {
      clearTimeout(this.presenceTimer);
      this.presenceTimer = null;
    }
    this.pendingPresenceSig = null;
    for (const state of this.voiceStates.values()) {
      if (state.timer) clearTimeout(state.timer);
      state.generation++;
    }
    this.voiceStates.clear();
  }

  refreshAll(): void {
    this.lastAppliedPresenceSig = '';
    this.pendingPresenceSig = null;
    for (const state of this.voiceStates.values()) {
      state.appliedStatus = null;
      state.hasDesired = false;
    }
    this.refreshBotPresence(true);
    for (const snap of this.players.listSnapshots()) {
      if (isFluxerGuildId(snap.guildId)) continue;
      this.scheduleVoiceChannelStatus(snap);
    }
  }

  private handleRateLimit(info: RateLimitData): void {
    const waitMs = Math.max(info.timeToReset ?? 0, info.retryAfter ?? 0) + 250;
    if (waitMs <= 250) return;
    const until = Date.now() + waitMs;

    if (info.global) {
      for (const state of this.voiceStates.values()) {
        state.nextAllowedAt = Math.max(state.nextAllowedAt, until);
      }
      return;
    }

    if (info.majorParameter && info.route?.includes('voice-status')) {
      const state = this.voiceStates.get(info.majorParameter);
      if (state) {
        state.nextAllowedAt = Math.max(state.nextAllowedAt, until);
      }
    }
  }

  // ==================== Bot Gateway Presence ====================

  private computeDesiredBotPresence(): { sig: string; payload: PresenceData } | null {
    if (!this.client?.user) return null;
    const global = this.db.getGlobalSettings();

    if (!global.rpcPresenceEnabled) {
      return {
        sig: '__OFF__',
        payload: { activities: [], status: 'online' },
      };
    }

    const activeSnapshots = this.players
      .listSnapshots()
      .filter(
        (s) =>
          !isFluxerGuildId(s.guildId) &&
          s.currentTrack &&
          (s.status === 'playing' || s.status === 'buffering'),
      );

    let text: string;
    let actType = ACTIVITY_TYPE_MAP[global.rpcActivityType] ?? ActivityType.Listening;

    if (activeSnapshots.length > 0) {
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
        return {
          sig: '__EMPTY__',
          payload: { activities: [], status: 'online' },
        };
      }
      actType = ActivityType.Listening;
    }

    const safeText = truncate(text, 128);
    const sig = `${actType}:${safeText}`;
    const payload: PresenceData = {
      status: 'online',
      activities: [
        actType === ActivityType.Custom
          ? { name: safeText, state: safeText, type: ActivityType.Custom }
          : { name: safeText, type: actType },
      ],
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

    // Avoid resetting debounce timer when unrelated events (e.g. cacheProgress) emit identical presence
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

    if (this.presenceTimer) {
      clearTimeout(this.presenceTimer);
    }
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

  private applyBotPresenceNow(sig: string, payload: PresenceData, now: number): void {
    if (!this.client?.user) return;
    this.lastAppliedPresenceSig = sig;
    this.presenceSentTimestamps.push(now);
    this.client.user.setPresence(payload);
  }

  // ==================== Voice Channel Status ====================

  private getOrCreateVoiceState(channelId: string): VoiceStatusChannelState {
    let state = this.voiceStates.get(channelId);
    if (!state) {
      state = {
        guildId: null,
        desiredStatus: '',
        hasDesired: false,
        appliedStatus: null,
        inFlight: false,
        dirty: false,
        timer: null,
        firstPendingAt: null,
        nextAllowedAt: 0,
        consecutiveFailures: 0,
        generation: 0,
      };
      this.voiceStates.set(channelId, state);
    }
    return state;
  }

  private computeDesiredVoiceStatus(snap: GuildPlayerSnapshot, settings: GuildSettings): string {
    if (!settings.voiceStatusEnabled || !snap.currentTrack) return '';
    if (snap.status === 'paused') {
      return truncate(`⏸️ ${snap.currentTrack.title}`, 500);
    }
    return truncate(
      interpolateTemplate(settings.voiceStatusTemplate, {
        title: snap.currentTrack.title,
        author: snap.currentTrack.author,
      }).trim(),
      500,
    );
  }

  private scheduleVoiceChannelStatus(snap: GuildPlayerSnapshot): void {
    if (!this.client || !snap.voiceChannelId) return;
    const channelId = snap.voiceChannelId;
    const settings = this.db.getGuildSettings(snap.guildId);
    const desired = this.computeDesiredVoiceStatus(snap, settings);
    const state = this.getOrCreateVoiceState(channelId);
    state.guildId = snap.guildId;

    // Ignore identical target (prevents cacheProgress / volume / queue events from starving timer)
    if (state.hasDesired && state.desiredStatus === desired) {
      if (state.appliedStatus === desired || state.inFlight || state.timer) {
        return;
      }
    }

    state.desiredStatus = desired;
    state.hasDesired = true;

    if (state.appliedStatus === desired && !state.inFlight) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
        state.firstPendingAt = null;
      }
      return;
    }

    if (state.inFlight) {
      state.dirty = true;
      return;
    }

    this.scheduleVoiceFlush(channelId, this.options.voiceDebounceMs);
  }

  private scheduleVoiceFlush(channelId: string, delayMs: number): void {
    if (!this.client) return;
    const state = this.getOrCreateVoiceState(channelId);
    if (state.inFlight) {
      state.dirty = true;
      return;
    }

    const now = Date.now();
    if (state.firstPendingAt === null) {
      state.firstPendingAt = now;
    }

    const safeDelay = Math.max(0, delayMs);
    const effectiveMaxWait = Math.max(this.options.voiceMaxWaitMs, safeDelay);
    const remainingMaxWait = Math.max(0, effectiveMaxWait - (now - state.firstPendingAt));
    const coalescedDelay = Math.min(safeDelay, remainingMaxWait);
    const pacingWait = Math.max(0, state.nextAllowedAt - now);
    const finalDelay = Math.max(coalescedDelay, pacingWait);

    if (state.timer) {
      clearTimeout(state.timer);
    }
    const timer = setTimeout(() => {
      state.timer = null;
      state.firstPendingAt = null;
      void this.flushVoiceChannelStatus(channelId);
    }, finalDelay);
    timer.unref?.();
    state.timer = timer;
  }

  async clearVoiceChannelStatus(channelId: string): Promise<void> {
    const state = this.getOrCreateVoiceState(channelId);
    state.guildId = null;
    state.desiredStatus = '';
    state.hasDesired = true;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    state.firstPendingAt = null;

    if (state.inFlight) {
      state.dirty = true;
      return;
    }

    await this.flushVoiceChannelStatus(channelId);
  }

  private async flushVoiceChannelStatus(channelId: string): Promise<void> {
    if (!this.client) return;
    const state = this.getOrCreateVoiceState(channelId);
    if (state.inFlight) {
      state.dirty = true;
      return;
    }

    // Re-evaluate against the latest live player snapshot when still attached to a guild
    if (state.guildId) {
      const player = this.players.get(state.guildId);
      const liveSnap = player?.getSnapshot();
      if (liveSnap && liveSnap.voiceChannelId === channelId) {
        state.desiredStatus = this.computeDesiredVoiceStatus(
          liveSnap,
          this.db.getGuildSettings(state.guildId),
        );
      }
    }

    const targetStatus = state.desiredStatus;
    if (state.appliedStatus === targetStatus) return;

    state.inFlight = true;
    const gen = state.generation;
    const client = this.client;

    try {
      await client.rest.put(`/channels/${channelId}/voice-status`, {
        body: { status: targetStatus },
      });
      if (state.generation === gen && this.client === client) {
        state.appliedStatus = targetStatus;
        state.consecutiveFailures = 0;
        state.nextAllowedAt = Math.max(
          state.nextAllowedAt,
          Date.now() + this.options.voiceMinIntervalMs,
        );
      }
    } catch (err) {
      if (state.generation === gen && this.client === client) {
        const status = (err as { status?: number })?.status;
        // Silently ignore missing permission (403) or deleted channel (404)
        if (status !== 403 && status !== 404) {
          state.consecutiveFailures++;
          const retryAfterMs = extractRetryAfterMs(err);
          const backoffMs = Math.min(
            this.options.voiceRetryMaxMs,
            this.options.voiceRetryBaseMs * Math.pow(2, Math.min(state.consecutiveFailures - 1, 4)),
          );
          const delayMs = retryAfterMs !== null ? Math.max(retryAfterMs + 250, 500) : backoffMs;
          state.nextAllowedAt = Math.max(state.nextAllowedAt, Date.now() + delayMs);
          state.dirty = true;
          console.warn(
            `[PresenceManager] 更新語音頻道狀態失敗 (${channelId}):`,
            (err as Error).message,
          );
        }
      }
    } finally {
      state.inFlight = false;
      if (this.client === client && state.generation === gen && state.dirty) {
        state.dirty = false;
        if (state.appliedStatus !== state.desiredStatus) {
          this.scheduleVoiceFlush(channelId, 200);
        }
      }
    }
  }
}
