import {
  MessageFlags,
  RESTEvents,
  type Client,
  type Message,
  type RateLimitData,
  type TextBasedChannel,
} from 'discord.js';
import type { PlayerManager } from '../audio/playerManager.js';
import type { AppDatabase } from '../db/repositories.js';
import { isFluxerGuildId } from '../platform/guildKey.js';
import type { GuildPlayerSnapshot, GuildSettings } from '../types/music.js';
import { renderPlayerPanel } from './panelRenderer.js';

export interface ControlPanelManagerOptions {
  stateDebounceMs?: number;
  stateMaxWaitMs?: number;
  progressIntervalMs?: number;
  minEditIntervalMs?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  permissionCooldownMs?: number;
}

const DEFAULT_OPTIONS: Required<ControlPanelManagerOptions> = {
  stateDebounceMs: 250,
  stateMaxWaitMs: 900,
  progressIntervalMs: 6000,
  minEditIntervalMs: 1200,
  retryBaseDelayMs: 2000,
  retryMaxDelayMs: 30_000,
  permissionCooldownMs: 30_000,
};

interface GuildPanelSyncState {
  inFlight: boolean;
  dirty: boolean;
  dirtyUrgent: boolean;
  dirtyForce: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  timerUrgent: boolean;
  firstPendingAt: number | null;
  lastCompletedAt: number;
  nextAllowedAt: number;
  lastRenderedStructuralSig: string | null;
  lastScheduledStructuralSig: string | null;
  lastRenderedPositionSec: number | null;
  consecutiveFailures: number;
  generation: number;
  controlChannelId: string | null;
}

export type PanelEditErrorKind =
  | 'missing_message'
  | 'legacy_incompatible'
  | 'no_access'
  | 'transient';

/**
 * Computes a structural signature of everything rendered by `renderPlayerPanel`
 * EXCEPT `positionSec` and `updatedUnix`, deliberately excluding `cacheState` and
 * `cacheProgress` so high-frequency download progress events do not trigger
 * redundant Discord edits or starve real playback state changes.
 */
export function computePanelStructuralSignature(
  snap: GuildPlayerSnapshot,
  settings: GuildSettings,
): string {
  const track = snap.currentTrack;
  return JSON.stringify({
    ch: settings.controlChannelId,
    msg: settings.controlMessageId,
    direct: settings.controlChannelDirectRequest,
    rmReact: settings.controlPanelRemoveReactions,
    status: snap.status,
    pausedEmpty: snap.pausedByEmptyChannel,
    vcId: snap.voiceChannelId,
    vcName: snap.voiceChannelName,
    hasHumans: snap.humanCount > 0,
    track: track
      ? [
          track.id,
          track.title,
          track.url,
          track.author,
          track.requesterName,
          track.durationSec,
          track.thumbnail,
        ]
      : null,
    playingDefault: snap.playingDefaultPlaylist,
    emptyLeaveAt: snap.emptyLeaveAt,
    queueLen: snap.queue.length,
    queueTop: snap.queue.slice(0, 5).map((q) => [q.id, q.title, q.url, q.durationSec]),
    hasHistory: snap.historyCount > 0,
    sourceMode: snap.playbackSourceMode,
    volume: snap.volume,
    loopMode: snap.loopMode,
    defName: snap.activeDefaultPlaylistName,
    defEnabled: snap.defaultPlaylistEnabled,
    defCount: snap.defaultPlaylistCount,
    defMode: snap.defaultPlaylistMode,
    defSuppressed: snap.defaultPlaylistSuppressed,
  });
}

export function classifyControlPanelEditError(
  err: unknown,
  isLegacyMessage: boolean,
): PanelEditErrorKind {
  const e = err as { code?: number | string; status?: number } | null | undefined;
  const code = typeof e?.code === 'string' ? Number.parseInt(e.code, 10) : e?.code;
  const status = e?.status;

  // Unknown Channel (10003), Missing Access (50001), Missing Permissions (50013)
  if (code === 10003 || code === 50001 || code === 50013 || status === 403) {
    return 'no_access';
  }
  // Unknown Message (10008) or HTTP 404 on message fetch/edit
  if (code === 10008 || status === 404) {
    return 'missing_message';
  }
  // Legacy non-V2 message rejected when converting to Components V2
  if (isLegacyMessage && (status === 400 || code === 50035 || code === 50006)) {
    return 'legacy_incompatible';
  }
  return 'transient';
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

export class ControlPanelManager {
  private client: Client | null = null;
  private readonly options: Required<ControlPanelManagerOptions>;
  private readonly states = new Map<string, GuildPanelSyncState>();
  private readonly onRestRateLimited = (info: RateLimitData): void => {
    this.handleRateLimit(info);
  };

  constructor(
    private readonly db: AppDatabase,
    private readonly players: PlayerManager,
    options: ControlPanelManagerOptions = {},
  ) {
    this.options = { ...DEFAULT_OPTIONS, ...options };

    this.players.on('stateUpdate', (snap: GuildPlayerSnapshot) => {
      this.handleStateUpdate(snap);
    });

    // Update control channel progress bar periodically while playing
    this.players.on('tick', (snap: GuildPlayerSnapshot) => {
      this.handleTick(snap);
    });
  }

  attachClient(client: Client): void {
    if (this.client && this.client !== client) {
      this.detachRestListener(this.client);
    }
    this.client = client;
    this.client.rest?.on?.(RESTEvents.RateLimited, this.onRestRateLimited);
  }

  detachClient(): void {
    if (this.client) {
      this.detachRestListener(this.client);
    }
    this.client = null;
    for (const state of this.states.values()) {
      if (state.timer) clearTimeout(state.timer);
      state.generation++;
    }
    this.states.clear();
  }

  private detachRestListener(client: Client): void {
    client.rest?.off?.(RESTEvents.RateLimited, this.onRestRateLimited);
  }

  private getOrCreateState(guildId: string): GuildPanelSyncState {
    let state = this.states.get(guildId);
    if (!state) {
      state = {
        inFlight: false,
        dirty: false,
        dirtyUrgent: false,
        dirtyForce: false,
        timer: null,
        timerUrgent: false,
        firstPendingAt: null,
        lastCompletedAt: 0,
        nextAllowedAt: 0,
        lastRenderedStructuralSig: null,
        lastScheduledStructuralSig: null,
        lastRenderedPositionSec: null,
        consecutiveFailures: 0,
        generation: 0,
        controlChannelId: null,
      };
      this.states.set(guildId, state);
    }
    return state;
  }

  private handleRateLimit(info: RateLimitData): void {
    const waitMs = Math.max(info.timeToReset ?? 0, info.retryAfter ?? 0) + 250;
    if (waitMs <= 250) return;
    const until = Date.now() + waitMs;

    if (info.global) {
      for (const state of this.states.values()) {
        state.nextAllowedAt = Math.max(state.nextAllowedAt, until);
      }
      return;
    }

    if (!info.majorParameter) return;
    for (const [guildId, state] of this.states.entries()) {
      const chId = state.controlChannelId ?? this.db.getGuildSettings(guildId).controlChannelId;
      if (chId === info.majorParameter) {
        state.nextAllowedAt = Math.max(state.nextAllowedAt, until);
      }
    }
  }

  private handleStateUpdate(snap: GuildPlayerSnapshot): void {
    if (!this.client || isFluxerGuildId(snap.guildId)) return;
    const settings = this.db.getGuildSettings(snap.guildId);
    if (!settings.controlChannelId) return;

    const state = this.getOrCreateState(snap.guildId);
    state.controlChannelId = settings.controlChannelId;
    const sig = computePanelStructuralSignature(snap, settings);
    const baseline = state.lastScheduledStructuralSig ?? state.lastRenderedStructuralSig;
    if (baseline !== null && sig === baseline) {
      return;
    }

    state.lastScheduledStructuralSig = sig;
    this.scheduleRefreshInternal(snap.guildId, this.options.stateDebounceMs, true, false);
  }

  private handleTick(snap: GuildPlayerSnapshot): void {
    if (!this.client || isFluxerGuildId(snap.guildId)) return;
    if (snap.status !== 'playing' || !snap.currentTrack) return;

    const settings = this.db.getGuildSettings(snap.guildId);
    if (!settings.controlChannelId) return;

    const state = this.getOrCreateState(snap.guildId);
    state.controlChannelId = settings.controlChannelId;

    // Never stack concurrent edits or disturb a pending timer
    if (state.inFlight || state.timer) return;

    const now = Date.now();
    if (now < state.nextAllowedAt) return;
    if (now - state.lastCompletedAt < this.options.progressIntervalMs) return;
    if (
      state.lastRenderedPositionSec !== null &&
      snap.positionSec === state.lastRenderedPositionSec
    ) {
      return;
    }

    this.scheduleRefreshInternal(snap.guildId, 100, false, false);
  }

  scheduleRefresh(guildId: string, delayMs = 300): void {
    if (!this.client || isFluxerGuildId(guildId)) return;
    const state = this.getOrCreateState(guildId);
    state.lastScheduledStructuralSig = null;
    this.scheduleRefreshInternal(guildId, delayMs, true, true);
  }

  private scheduleRefreshInternal(
    guildId: string,
    delayMs: number,
    urgent: boolean,
    force: boolean,
  ): void {
    if (!this.client) return;
    const state = this.getOrCreateState(guildId);

    if (state.inFlight) {
      state.dirty = true;
      if (urgent) state.dirtyUrgent = true;
      if (force) state.dirtyForce = true;
      return;
    }

    // Do not let a low-priority progress tick overwrite or delay an urgent update
    if (!urgent && state.timer && state.timerUrgent) {
      return;
    }

    const now = Date.now();
    if (state.firstPendingAt === null) {
      state.firstPendingAt = now;
    }

    const safeDelay = Math.max(0, delayMs);
    const effectiveMaxWait = Math.max(this.options.stateMaxWaitMs, safeDelay);
    const remainingMaxWait = Math.max(0, effectiveMaxWait - (now - state.firstPendingAt));
    const coalescedDelay = Math.min(safeDelay, remainingMaxWait);
    const pacingWait = Math.max(0, state.nextAllowedAt - now);
    const finalDelay = Math.max(coalescedDelay, pacingWait);

    if (state.timer) {
      clearTimeout(state.timer);
    }

    const timer = setTimeout(() => {
      state.timer = null;
      state.timerUrgent = false;
      state.firstPendingAt = null;
      void this.refreshControlPanel(guildId);
    }, finalDelay);
    timer.unref?.();
    state.timer = timer;
    state.timerUrgent = urgent;
  }

  async deployControlPanel(guildId: string, channelId: string): Promise<{ messageId: string }> {
    if (!this.client) throw new Error('Discord 尚未連線');
    const channel = await this.client.channels.fetch(channelId);
    if (!channel || !channel.isTextBased() || !('send' in channel)) {
      throw new Error('指定的頻道不是可發送訊息的文字頻道。');
    }

    // Invalidate any pending or in-flight refresh for this guild before re-deploying
    const state = this.getOrCreateState(guildId);
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
      state.timerUrgent = false;
    }
    state.firstPendingAt = null;
    state.dirty = false;
    state.dirtyUrgent = false;
    state.dirtyForce = false;
    state.generation++;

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
    const saved = this.db.updateGuildSettings(guildId, {
      controlChannelId: channelId,
      controlMessageId: sent.id,
    });
    state.controlChannelId = channelId;
    this.markSuccess(state, snap, saved);
    return { messageId: sent.id };
  }

  async refreshControlPanel(guildId: string): Promise<void> {
    if (!this.client) return;
    const state = this.getOrCreateState(guildId);

    // Single-flight guard: collapse overlapping calls into one latest-wins trailing flush
    if (state.inFlight) {
      state.dirty = true;
      state.dirtyUrgent = true;
      state.dirtyForce = true;
      return;
    }

    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
      state.timerUrgent = false;
    }
    state.firstPendingAt = null;

    const settings = this.db.getGuildSettings(guildId);
    if (!settings.controlChannelId) return;

    state.controlChannelId = settings.controlChannelId;
    state.inFlight = true;
    const gen = state.generation;
    const client = this.client;

    try {
      const channel = await client.channels.fetch(settings.controlChannelId);
      if (!channel || !channel.isTextBased() || !('messages' in channel) || !('send' in channel)) {
        return;
      }
      if (state.generation !== gen || this.client !== client) return;

      const latestSettings = this.db.getGuildSettings(guildId);
      if (!latestSettings.controlChannelId || latestSettings.controlChannelId !== settings.controlChannelId) {
        return;
      }

      if (latestSettings.controlMessageId) {
        let fetchedMsg: Message | null = null;
        let isLegacyMessage = false;
        try {
          fetchedMsg = await channel.messages.fetch(latestSettings.controlMessageId);
          if (state.generation !== gen || this.client !== client) return;

          isLegacyMessage = !fetchedMsg.flags.has(MessageFlags.IsComponentsV2);
          // Read the freshest snapshot right before sending PATCH
          const freshSettings = this.db.getGuildSettings(guildId);
          const snap = this.players.getOrCreate(guildId).getSnapshot();
          const payload = renderPlayerPanel(snap, freshSettings, { isControlChannel: true });

          await fetchedMsg.edit(
            isLegacyMessage ? { content: null, embeds: [], ...payload } : payload,
          );
          if (freshSettings.controlPanelRemoveReactions && fetchedMsg.reactions.cache.size > 0) {
            await fetchedMsg.reactions.removeAll().catch(() => undefined);
          }
          if (state.generation === gen && this.client === client) {
            this.markSuccess(state, snap, freshSettings);
          }
          return;
        } catch (editErr) {
          if (state.generation !== gen || this.client !== client) return;
          const kind = classifyControlPanelEditError(editErr, isLegacyMessage);
          if (kind === 'legacy_incompatible') {
            if (fetchedMsg) {
              await fetchedMsg.delete().catch(() => undefined);
            }
          } else if (kind === 'missing_message') {
            // Message was deleted externally -> fall through to recreate cleanly
          } else if (kind === 'no_access') {
            state.nextAllowedAt = Math.max(
              state.nextAllowedAt,
              Date.now() + this.options.permissionCooldownMs,
            );
            console.warn(
              `[ControlPanelManager] 無法存取控制面板頻道 (${guildId}):`,
              (editErr as Error).message,
            );
            return;
          } else {
            this.scheduleTransientRetry(state, editErr);
            console.warn(
              `[ControlPanelManager] 編輯控制面板暫時失敗，保留原訊息並排程重試 (${guildId}):`,
              (editErr as Error).message,
            );
            return;
          }
        }
      }

      // Initial deploy fallback or recreation after confirmed message deletion / legacy conversion failure
      const freshSettings = this.db.getGuildSettings(guildId);
      const snap = this.players.getOrCreate(guildId).getSnapshot();
      const payload = renderPlayerPanel(snap, freshSettings, { isControlChannel: true });
      const sent = (await (channel as TextBasedChannel & { send: Function }).send(payload)) as Message;
      if (state.generation !== gen || this.client !== client) return;

      const updated = this.db.updateGuildSettings(guildId, { controlMessageId: sent.id });
      this.markSuccess(state, snap, updated);
    } catch (err) {
      if (state.generation === gen && this.client === client) {
        const kind = classifyControlPanelEditError(err, false);
        if (kind === 'no_access') {
          state.nextAllowedAt = Math.max(
            state.nextAllowedAt,
            Date.now() + this.options.permissionCooldownMs,
          );
        } else {
          this.scheduleTransientRetry(state, err);
        }
        console.warn(`[ControlPanelManager] 更新控制面板失敗 (${guildId}):`, (err as Error).message);
      }
    } finally {
      state.inFlight = false;
      if (this.client === client && state.generation === gen && state.dirty) {
        const wasUrgent = state.dirtyUrgent;
        const wasForced = state.dirtyForce;
        state.dirty = false;
        state.dirtyUrgent = false;
        state.dirtyForce = false;

        let needsFollowUp = wasForced;
        if (!needsFollowUp) {
          const currentSettings = this.db.getGuildSettings(guildId);
          if (currentSettings.controlChannelId) {
            const currentSnap = this.players.getOrCreate(guildId).getSnapshot();
            const currentSig = computePanelStructuralSignature(currentSnap, currentSettings);
            needsFollowUp =
              currentSig !== state.lastRenderedStructuralSig ||
              (!wasUrgent && currentSnap.positionSec !== state.lastRenderedPositionSec);
          }
        }

        if (needsFollowUp) {
          this.scheduleRefreshInternal(guildId, wasUrgent ? 150 : 300, wasUrgent, wasForced);
        }
      }
    }
  }

  private markSuccess(
    state: GuildPanelSyncState,
    snap: GuildPlayerSnapshot,
    settings: GuildSettings,
  ): void {
    const now = Date.now();
    const sig = computePanelStructuralSignature(snap, settings);
    state.lastCompletedAt = now;
    state.nextAllowedAt = Math.max(state.nextAllowedAt, now + this.options.minEditIntervalMs);
    state.consecutiveFailures = 0;
    state.lastRenderedStructuralSig = sig;
    state.lastScheduledStructuralSig = sig;
    state.lastRenderedPositionSec = snap.positionSec;
  }

  private scheduleTransientRetry(state: GuildPanelSyncState, err: unknown): void {
    state.consecutiveFailures++;
    const retryAfterMs = extractRetryAfterMs(err);
    const backoffMs = Math.min(
      this.options.retryMaxDelayMs,
      this.options.retryBaseDelayMs * Math.pow(2, Math.min(state.consecutiveFailures - 1, 5)),
    );
    const delayMs = retryAfterMs !== null ? Math.max(retryAfterMs + 250, 500) : backoffMs;
    state.nextAllowedAt = Math.max(state.nextAllowedAt, Date.now() + delayMs);
    state.dirty = true;
    state.dirtyUrgent = true;
    state.dirtyForce = true;
  }
}
