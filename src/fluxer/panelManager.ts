import type { Client, Message } from '@fluxerjs/core';
import type { PlayerManager } from '../audio/playerManager.js';
import type { AppDatabase } from '../db/repositories.js';
import { computePanelStructuralSignature } from '../discord/panelManager.js';
import { isFluxerGuildId } from '../platform/guildKey.js';
import type { GuildPlayerSnapshot, GuildSettings } from '../types/music.js';
import { FLUXER_PANEL_REACTIONS, renderFluxerPlayerPanel } from './panelRenderer.js';

export interface FluxerControlPanelManagerOptions {
  stateDebounceMs?: number;
  stateMaxWaitMs?: number;
  progressIntervalMs?: number;
  minEditIntervalMs?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  permissionCooldownMs?: number;
}

const DEFAULT_OPTIONS: Required<FluxerControlPanelManagerOptions> = {
  stateDebounceMs: 300,
  stateMaxWaitMs: 1000,
  progressIntervalMs: 6000,
  minEditIntervalMs: 1500,
  retryBaseDelayMs: 2500,
  retryMaxDelayMs: 30_000,
  permissionCooldownMs: 30_000,
};

interface FluxerPanelSyncState {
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
}

type SendableFluxerChannel = {
  send: (options: unknown) => Promise<Message>;
  messages?: {
    fetch: (id: string) => Promise<Message>;
  };
};

function isMissingMessageError(err: unknown): boolean {
  const e = err as { status?: number; code?: string | number } | null | undefined;
  return e?.status === 404 || e?.code === 10008 || e?.code === 'MESSAGE_NOT_FOUND';
}

function isNoAccessError(err: unknown): boolean {
  const e = err as { status?: number; code?: string | number } | null | undefined;
  return e?.status === 403 || e?.code === 50001 || e?.code === 50013 || e?.code === 10003;
}

export class FluxerControlPanelManager {
  private client: Client | null = null;
  private prefix = '!';
  private readonly options: Required<FluxerControlPanelManagerOptions>;
  private readonly states = new Map<string, FluxerPanelSyncState>();

  constructor(
    private readonly db: AppDatabase,
    private readonly players: PlayerManager,
    options: FluxerControlPanelManagerOptions = {},
  ) {
    this.options = { ...DEFAULT_OPTIONS, ...options };

    this.players.on('stateUpdate', (snap: GuildPlayerSnapshot) => {
      if (!isFluxerGuildId(snap.guildId)) return;
      this.handleStateUpdate(snap);
    });

    this.players.on('tick', (snap: GuildPlayerSnapshot) => {
      if (!isFluxerGuildId(snap.guildId)) return;
      this.handleTick(snap);
    });
  }

  attachClient(client: Client, prefix = '!'): void {
    this.client = client;
    this.prefix = prefix.trim() || '!';
  }

  detachClient(): void {
    this.client = null;
    for (const state of this.states.values()) {
      if (state.timer) clearTimeout(state.timer);
      state.generation++;
    }
    this.states.clear();
  }

  private getOrCreateState(guildId: string): FluxerPanelSyncState {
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
      };
      this.states.set(guildId, state);
    }
    return state;
  }

  private handleStateUpdate(snap: GuildPlayerSnapshot): void {
    if (!this.client) return;
    const settings = this.db.getGuildSettings(snap.guildId);
    if (!settings.controlChannelId) return;

    const state = this.getOrCreateState(snap.guildId);
    const sig = computePanelStructuralSignature(snap, settings);
    const baseline = state.lastScheduledStructuralSig ?? state.lastRenderedStructuralSig;
    if (baseline !== null && sig === baseline) return;

    state.lastScheduledStructuralSig = sig;
    this.scheduleRefreshInternal(snap.guildId, this.options.stateDebounceMs, true, false);
  }

  private handleTick(snap: GuildPlayerSnapshot): void {
    if (!this.client) return;
    if (snap.status !== 'playing' || !snap.currentTrack) return;

    const settings = this.db.getGuildSettings(snap.guildId);
    if (!settings.controlChannelId) return;

    const state = this.getOrCreateState(snap.guildId);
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
    if (!this.client || !isFluxerGuildId(guildId)) return;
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

    if (!urgent && state.timer && state.timerUrgent) return;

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

    if (state.timer) clearTimeout(state.timer);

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

  private async seedControlReactions(msg: Message): Promise<void> {
    for (const emoji of FLUXER_PANEL_REACTIONS) {
      try {
        await msg.react(emoji);
      } catch {
        // Ignore individual reaction failures (e.g. missing Add Reactions permission)
        break;
      }
    }
  }

  private async resolveTextChannel(channelId: string): Promise<SendableFluxerChannel | null> {
    if (!this.client) return null;
    try {
      const ch = await this.client.channels.resolve(channelId);
      if (ch && 'send' in ch && typeof ch.send === 'function') {
        return ch as unknown as SendableFluxerChannel;
      }
      return null;
    } catch {
      return null;
    }
  }

  async deployControlPanel(guildId: string, channelId: string): Promise<{ messageId: string }> {
    if (!this.client) throw new Error('Fluxer 尚未連線');
    const channel = await this.resolveTextChannel(channelId);
    if (!channel) {
      throw new Error('指定的頻道不是可發送訊息的文字頻道。');
    }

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
        const oldCh = await this.resolveTextChannel(oldSettings.controlChannelId);
        const oldMsg = await oldCh?.messages?.fetch(oldSettings.controlMessageId);
        await oldMsg?.delete();
      } catch {
        // ignore if already deleted
      }
    }

    const settings = this.db.updateGuildSettings(guildId, {
      controlChannelId: channelId,
      controlMessageId: null,
    });
    const snap = this.players.getOrCreate(guildId).getSnapshot();
    const payload = renderFluxerPlayerPanel(snap, settings, this.prefix);

    const sent = await channel.send(payload);
    const saved = this.db.updateGuildSettings(guildId, {
      controlChannelId: channelId,
      controlMessageId: sent.id,
    });
    this.markSuccess(state, snap, saved);
    void this.seedControlReactions(sent);
    return { messageId: sent.id };
  }

  async refreshControlPanel(guildId: string): Promise<void> {
    if (!this.client) return;
    const state = this.getOrCreateState(guildId);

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

    state.inFlight = true;
    const gen = state.generation;
    const client = this.client;

    try {
      const channel = await this.resolveTextChannel(settings.controlChannelId);
      if (!channel) return;
      if (state.generation !== gen || this.client !== client) return;

      const latestSettings = this.db.getGuildSettings(guildId);
      if (
        !latestSettings.controlChannelId ||
        latestSettings.controlChannelId !== settings.controlChannelId
      ) {
        return;
      }

      if (latestSettings.controlMessageId && channel.messages) {
        try {
          const msg = await channel.messages.fetch(latestSettings.controlMessageId);
          if (state.generation !== gen || this.client !== client) return;

          const freshSettings = this.db.getGuildSettings(guildId);
          const snap = this.players.getOrCreate(guildId).getSnapshot();
          const payload = renderFluxerPlayerPanel(snap, freshSettings, this.prefix);
          await msg.edit(payload);

          if (state.generation === gen && this.client === client) {
            this.markSuccess(state, snap, freshSettings);
          }
          return;
        } catch (editErr) {
          if (state.generation !== gen || this.client !== client) return;
          if (isMissingMessageError(editErr)) {
            // Fall through to recreate deleted panel
          } else if (isNoAccessError(editErr)) {
            state.nextAllowedAt = Math.max(
              state.nextAllowedAt,
              Date.now() + this.options.permissionCooldownMs,
            );
            return;
          } else {
            this.scheduleTransientRetry(state);
            console.warn(
              `[FluxerControlPanelManager] 編輯面板失敗 (${guildId}):`,
              (editErr as Error).message,
            );
            return;
          }
        }
      }

      const freshSettings = this.db.getGuildSettings(guildId);
      const snap = this.players.getOrCreate(guildId).getSnapshot();
      const payload = renderFluxerPlayerPanel(snap, freshSettings, this.prefix);
      const sent = await channel.send(payload);
      if (state.generation !== gen || this.client !== client) return;

      const updated = this.db.updateGuildSettings(guildId, { controlMessageId: sent.id });
      this.markSuccess(state, snap, updated);
      void this.seedControlReactions(sent);
    } catch (err) {
      if (state.generation === gen && this.client === client) {
        if (isNoAccessError(err)) {
          state.nextAllowedAt = Math.max(
            state.nextAllowedAt,
            Date.now() + this.options.permissionCooldownMs,
          );
        } else {
          this.scheduleTransientRetry(state);
        }
        console.warn(
          `[FluxerControlPanelManager] 更新面板失敗 (${guildId}):`,
          (err as Error).message,
        );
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
          this.scheduleRefreshInternal(guildId, wasUrgent ? 200 : 350, wasUrgent, wasForced);
        }
      }
    }
  }

  private markSuccess(
    state: FluxerPanelSyncState,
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

  private scheduleTransientRetry(state: FluxerPanelSyncState): void {
    state.consecutiveFailures++;
    const backoffMs = Math.min(
      this.options.retryMaxDelayMs,
      this.options.retryBaseDelayMs * Math.pow(2, Math.min(state.consecutiveFailures - 1, 5)),
    );
    state.nextAllowedAt = Math.max(state.nextAllowedAt, Date.now() + backoffMs);
    state.dirty = true;
    state.dirtyUrgent = true;
    state.dirtyForce = true;
  }
}
