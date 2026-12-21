import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough, type Readable } from 'node:stream';
import type { AppDatabase } from '../db/repositories.js';
import type { SpotifyPlaybackMode, Track } from '../types/music.js';
import type { GoLibrespotClient, GoLibrespotEvent } from './goLibrespotClient.js';
import type {
  GoLibrespotManager,
  ParsedTrackLoadError,
  SpotifyPcmBridge,
} from './goLibrespotManager.js';
import { toSpotifyUri } from './playlistUrl.js';

export interface SpotifyLiveStreamHandle {
  stream: Readable;
  cleanup: () => void;
  startPlayback?: () => Promise<void>;
}

export interface ConnectCastTrackUpdate {
  guildId: string;
  track: Track;
  positionSec: number;
}

export interface QueueTrackMetadataUpdate {
  guildId: string;
  trackKey: string;
  thumbnail: string | null;
  durationSec: number;
}

export interface SpotifyCoordinatorDeps {
  db: AppDatabase;
  client: Pick<
    GoLibrespotClient,
    'play' | 'pause' | 'resume' | 'next' | 'prev' | 'seek' | 'getStatus' | 'on' | 'off'
  >;
  pcmBridge: SpotifyPcmBridge;
  isReady: () => boolean;
  setSessionMeta?: (guildId: string | null, mode: SpotifyPlaybackMode) => void;
  getAutoAttachCandidateGuildId?: () => string | null;
  subscribeTrackLoadErrors?: (listener: (err: ParsedTrackLoadError) => void) => () => void;
  minPlaySpacingMs?: number;
  code2RetryDelayMs?: number;
}

/**
 * Coordinates the single-account `go-librespot` Spotify Connect session across guilds.
 * Supports both:
 * 1. `queue_track`: Playing a specific Spotify track URI from a GuildPlayer's queue/default playlist.
 * 2. `connect_cast`: Binding a guild to receive live playback cast from official Spotify apps with two-way sync.
 */
export class SpotifyPlaybackCoordinator extends EventEmitter {
  private activeGuildId: string | null = null;
  private activeMode: SpotifyPlaybackMode = 'idle';
  private activeTrackUri: string | null = null;
  private activeTrackStarted = false;
  private activeTrackRetried = false;
  private activePassThrough: PassThrough | null = null;
  private queueSessionId = 0;
  private lastPlaySentAt = 0;
  private cooldownUntil = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly minPlaySpacingMs: number;
  private readonly code2RetryDelayMs: number;
  private readonly onDaemonEventBound: (evt: GoLibrespotEvent) => void;
  private readonly unsubscribeTrackErrors: (() => void) | null;

  constructor(private readonly deps: SpotifyCoordinatorDeps) {
    super();
    this.minPlaySpacingMs = deps.minPlaySpacingMs ?? 450;
    this.code2RetryDelayMs = deps.code2RetryDelayMs ?? 2_500;
    this.onDaemonEventBound = (evt) => this.handleDaemonEvent(evt);
    this.deps.client.on('event', this.onDaemonEventBound);
    this.unsubscribeTrackErrors = deps.subscribeTrackLoadErrors
      ? deps.subscribeTrackLoadErrors((err) => this.handleTrackLoadError(err))
      : null;
  }

  static fromManager(
    db: AppDatabase,
    manager: GoLibrespotManager,
    getAutoAttachCandidateGuildId?: () => string | null,
  ): SpotifyPlaybackCoordinator {
    return new SpotifyPlaybackCoordinator({
      db,
      client: manager.client,
      pcmBridge: manager.pcmBridge,
      isReady: () => manager.isReady(),
      setSessionMeta: (guildId, mode) => manager.setActiveSessionMeta(guildId, mode),
      getAutoAttachCandidateGuildId,
      subscribeTrackLoadErrors: (listener) => {
        manager.on('trackLoadError', listener);
        return () => manager.off('trackLoadError', listener);
      },
    });
  }

  dispose(): void {
    this.deps.client.off('event', this.onDaemonEventBound);
    this.unsubscribeTrackErrors?.();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.teardownActiveStream(false);
    this.setLease(null, 'idle');
  }

  isReady(): boolean {
    return this.deps.isReady();
  }

  getActiveGuildId(): string | null {
    return this.activeGuildId;
  }

  getActiveMode(): SpotifyPlaybackMode {
    return this.activeMode;
  }

  isConnectCastActive(guildId: string): boolean {
    return this.activeMode === 'connect_cast' && this.activeGuildId === guildId;
  }

  private setLease(guildId: string | null, mode: SpotifyPlaybackMode): void {
    this.activeGuildId = guildId;
    this.activeMode = mode;
    if (mode !== 'queue_track') {
      this.activeTrackUri = null;
      this.activeTrackStarted = false;
      this.activeTrackRetried = false;
      if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }
    }
    this.deps.setSessionMeta?.(guildId, mode);
    this.emit('leaseChange', { guildId, mode });
  }

  private assertReadyAndAllowed(guildId: string): void {
    const settings = this.deps.db.getGuildSettings(guildId);
    if (settings.playbackSourceMode === 'youtube') {
      throw new Error('此伺服器目前為 YouTube 模式，請先至設定切換為「Spotify 模式」或「雙模式」。');
    }
    if (!this.deps.isReady()) {
      throw new Error(
        'Spotify 直連播放引擎 (go-librespot) 尚未就緒，請確認運行環境為 Linux/Docker 並於網頁「全域設定」完成 Spotify Premium 裝置授權。',
      );
    }
    if (this.activeGuildId && this.activeGuildId !== guildId) {
      throw new Error(
        'Spotify 播放核心目前正由其他伺服器使用中（單一 Premium 帳號同一時間僅支援一個伺服器播放 Spotify）。',
      );
    }
  }

  private createAttachedPassThrough(): PassThrough {
    this.teardownActiveStream(false);
    const pt = new PassThrough({ highWaterMark: 256 * 1024 });
    this.activePassThrough = pt;
    this.deps.pcmBridge.attachSink(pt);
    return pt;
  }

  private teardownActiveStream(endGracefully: boolean): void {
    const pt = this.activePassThrough;
    this.activePassThrough = null;
    if (!pt) return;
    this.deps.pcmBridge.detachSink(pt);
    try {
      if (endGracefully && !pt.destroyed && !pt.writableEnded) {
        pt.end();
      } else if (!pt.destroyed) {
        pt.destroy();
      }
    } catch {
      // ignore
    }
  }

  // ==================== Mode A: Integrated Queue Playback ====================

  /**
   * Acquires the Spotify lease and attaches the PCM PassThrough BEFORE sending `/player/play`,
   * so downstream FFmpeg + PcmMixer can begin draining the FIFO before go-librespot starts writing.
   */
  prepareTrackForGuild(
    guildId: string,
    trackUrlOrUri: string,
    seekSec = 0,
  ): SpotifyLiveStreamHandle {
    this.assertReadyAndAllowed(guildId);

    const uri = toSpotifyUri(trackUrlOrUri);
    if (!uri) {
      throw new Error(`無法辨識 Spotify 曲目 URI：${trackUrlOrUri}`);
    }

    if (this.activeMode === 'connect_cast' && this.activeGuildId === guildId) {
      this.emit('connectUnbound', { guildId });
    }

    const sessionId = ++this.queueSessionId;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.setLease(guildId, 'queue_track');
    this.activeTrackUri = uri;
    this.activeTrackStarted = false;
    this.activeTrackRetried = false;

    const pt = this.createAttachedPassThrough();

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (this.retryTimer && this.queueSessionId === sessionId) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }
      if (this.activePassThrough === pt) {
        this.teardownActiveStream(false);
      }
      if (
        this.activeGuildId === guildId &&
        this.activeMode === 'queue_track' &&
        this.queueSessionId === sessionId
      ) {
        this.setLease(null, 'idle');
        void this.deps.client.pause().catch(() => undefined);
      }
    };

    const startPlayback = async () => {
      const now = Date.now();
      const waitUntil = Math.max(this.lastPlaySentAt + this.minPlaySpacingMs, this.cooldownUntil);
      if (waitUntil > now) {
        await new Promise((r) => setTimeout(r, waitUntil - now));
      }
      if (cleaned || this.queueSessionId !== sessionId) return;

      this.lastPlaySentAt = Date.now();
      try {
        await this.deps.client.play({ uri, paused: false });
        if (seekSec > 0 && !cleaned && this.queueSessionId === sessionId) {
          await this.deps.client.seek(Math.floor(seekSec * 1000));
        }
      } catch (err) {
        if (this.queueSessionId === sessionId) {
          this.teardownActiveStream(false);
          this.setLease(null, 'idle');
        }
        throw new Error(`Spotify 直連起播失敗：${(err as Error).message}`);
      }
    };

    return { stream: pt, cleanup, startPlayback };
  }

  async startTrackForGuild(
    guildId: string,
    trackUrlOrUri: string,
    seekSec = 0,
  ): Promise<SpotifyLiveStreamHandle> {
    const handle = this.prepareTrackForGuild(guildId, trackUrlOrUri, seekSec);
    await handle.startPlayback?.();
    return handle;
  }

  async pauseForGuild(guildId: string): Promise<void> {
    if (this.activeGuildId !== guildId) return;
    await this.deps.client.pause().catch(() => undefined);
  }

  async resumeForGuild(guildId: string): Promise<void> {
    if (this.activeGuildId !== guildId) return;
    await this.deps.client.resume().catch(() => undefined);
  }

  async seekForGuild(guildId: string, seconds: number): Promise<void> {
    if (this.activeGuildId !== guildId) return;
    await this.deps.client.seek(Math.max(0, Math.floor(seconds * 1000)));
  }

  async nextForConnectGuild(guildId: string): Promise<void> {
    if (!this.isConnectCastActive(guildId)) return;
    await this.deps.client.next();
  }

  async prevForConnectGuild(guildId: string): Promise<void> {
    if (!this.isConnectCastActive(guildId)) return;
    await this.deps.client.prev();
  }

  releaseGuild(guildId: string, pauseDaemon = true): void {
    if (this.activeGuildId !== guildId) return;
    const wasConnect = this.activeMode === 'connect_cast';
    this.teardownActiveStream(false);
    this.setLease(null, 'idle');
    if (pauseDaemon) {
      void this.deps.client.pause().catch(() => undefined);
    }
    if (wasConnect) {
      this.emit('connectUnbound', { guildId });
    }
  }

  // ==================== Mode B: Spotify Connect Cast Mode ====================

  async bindConnectGuild(guildId: string): Promise<SpotifyLiveStreamHandle> {
    this.assertReadyAndAllowed(guildId);

    this.setLease(guildId, 'connect_cast');
    const pt = this.createAttachedPassThrough();
    this.emit('connectBound', { guildId });

    // Hydrate current track state immediately if Spotify Connect already has an active track
    try {
      const status = await this.deps.client.getStatus(3_000);
      if (status?.track?.uri && this.isConnectCastActive(guildId)) {
        const track = this.buildConnectTrack(status.track as unknown as Record<string, unknown>);
        if (track) {
          const positionSec = Math.max(0, Math.floor(Number(status.track.position ?? 0) / 1000));
          this.emit('connectTrack', { guildId, track, positionSec } satisfies ConnectCastTrackUpdate);
        }
        if (status.paused) {
          this.emit('connectPaused', { guildId });
        } else if (!status.stopped) {
          this.emit('connectPlaying', { guildId });
        }
      }
    } catch {
      // ignore initial status fetch failures; WS events will sync
    }

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (this.activePassThrough === pt) {
        this.teardownActiveStream(false);
      }
      if (this.isConnectCastActive(guildId)) {
        this.setLease(null, 'idle');
        void this.deps.client.pause().catch(() => undefined);
        this.emit('connectUnbound', { guildId });
      }
    };

    return { stream: pt, cleanup };
  }

  unbindConnectGuild(guildId: string): void {
    if (!this.isConnectCastActive(guildId)) return;
    this.releaseGuild(guildId, true);
  }

  // ==================== Daemon WebSocket Event Handling ====================

  private buildConnectTrack(data: Record<string, unknown>): Track | null {
    const rawUri = typeof data.uri === 'string' ? data.uri : '';
    const match = rawUri.match(/^spotify:(track|episode):([A-Za-z0-9]{22})$/i);
    if (!match) return null;

    const itemType = match[1].toLowerCase();
    const id = match[2];
    const url = `https://open.spotify.com/${itemType}/${id}`;
    const artists = Array.isArray(data.artist_names)
      ? data.artist_names.filter((a): a is string => typeof a === 'string').join(', ')
      : 'Spotify';
    const durationMs = Number(data.duration ?? 0);
    const durationSec = Number.isFinite(durationMs) && durationMs > 0 ? Math.floor(durationMs / 1000) : 0;

    return {
      id: crypto.randomUUID(),
      trackKey: `sp_${id}`,
      title: typeof data.name === 'string' && data.name.trim() ? data.name.trim() : 'Spotify 曲目',
      author: artists || 'Spotify',
      url,
      durationSec,
      thumbnail: typeof data.album_cover_url === 'string' && data.album_cover_url ? data.album_cover_url : null,
      source: 'spotify',
      requesterId: 'spotify-connect',
      requesterName: 'Spotify Connect',
      addedAt: Date.now(),
      cacheState: 'idle',
      cacheProgress: 0,
    };
  }

  private handleDaemonEvent(evt: GoLibrespotEvent): void {
    const data = evt.data ?? {};

    // Auto-attach Spotify Connect cast if idle and a single eligible guild is waiting in voice
    if (
      this.activeMode === 'idle' &&
      (evt.type === 'active' || evt.type === 'playing' || evt.type === 'metadata')
    ) {
      const candidateGuildId = this.deps.getAutoAttachCandidateGuildId?.() ?? null;
      if (candidateGuildId) {
        const settings = this.deps.db.getGuildSettings(candidateGuildId);
        if (settings.playbackSourceMode === 'spotify' || settings.playbackSourceMode === 'dual') {
          this.emit('connectAutoAttachRequested', { guildId: candidateGuildId });
        }
      }
      return;
    }

    if (this.activeMode === 'queue_track' && this.activeGuildId) {
      const evtUri = typeof data.uri === 'string' ? data.uri : null;
      if (
        (evt.type === 'will_play' || evt.type === 'playing' || evt.type === 'metadata') &&
        evtUri
      ) {
        if (evtUri === this.activeTrackUri) {
          this.activeTrackStarted = true;
          if (evt.type === 'metadata') {
            const match = evtUri.match(/^spotify:(?:track|episode):([A-Za-z0-9]{22})$/i);
            const albumCover =
              typeof data.album_cover_url === 'string' && data.album_cover_url.trim()
                ? data.album_cover_url.trim()
                : null;
            const durMs = Number(data.duration ?? 0);
            const durationSec =
              Number.isFinite(durMs) && durMs > 0 ? Math.floor(durMs / 1000) : 0;
            if (match && (albumCover || durationSec > 0)) {
              this.emit('queueTrackMetadata', {
                guildId: this.activeGuildId,
                trackKey: `sp_${match[1]}`,
                thumbnail: albumCover,
                durationSec,
              } satisfies QueueTrackMetadataUpdate);
            }
          }
        } else if (this.activeTrackStarted) {
          // go-librespot moved away from our active track to another context track -> end current stream cleanly
          this.teardownActiveStream(true);
          void this.deps.client.pause().catch(() => undefined);
        }
      } else if (evt.type === 'not_playing' || evt.type === 'stopped') {
        if (!evtUri || !this.activeTrackUri || evtUri === this.activeTrackUri) {
          this.teardownActiveStream(true);
        }
      } else if (evt.type === 'playback_error') {
        const msg =
          typeof data.message === 'string'
            ? data.message
            : typeof data.error === 'string'
              ? data.error
              : 'Spotify 串流播放發生錯誤';
        const pt = this.activePassThrough;
        this.teardownActiveStream(false);
        this.emit('queuePlaybackError', { guildId: this.activeGuildId, error: msg });
        if (pt && !pt.destroyed) {
          pt.destroy(new Error(msg));
        }
      }
      return;
    }

    if (this.activeMode === 'connect_cast' && this.activeGuildId) {
      const guildId = this.activeGuildId;
      if (evt.type === 'metadata') {
        const track = this.buildConnectTrack(data);
        if (track) {
          const positionSec = Math.max(0, Math.floor(Number(data.position ?? 0) / 1000));
          this.emit('connectTrack', { guildId, track, positionSec } satisfies ConnectCastTrackUpdate);
        }
      } else if (evt.type === 'playing') {
        this.emit('connectPlaying', { guildId });
      } else if (evt.type === 'paused') {
        this.emit('connectPaused', { guildId });
      } else if (evt.type === 'seek') {
        const positionSec = Math.max(0, Math.floor(Number(data.position ?? 0) / 1000));
        this.emit('connectSeek', { guildId, positionSec });
      } else if (evt.type === 'inactive' || evt.type === 'stopped') {
        this.emit('connectStopped', { guildId });
      }
    }
  }

  private handleTrackLoadError(err: ParsedTrackLoadError): void {
    if (err.code === 2) {
      this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + this.code2RetryDelayMs);
    }

    if (this.activeMode !== 'queue_track' || !this.activeGuildId || !this.activeTrackUri) {
      return;
    }
    if (err.uri.toLowerCase() !== this.activeTrackUri.toLowerCase()) {
      return;
    }

    const sessionId = this.queueSessionId;
    const targetUri = this.activeTrackUri;

    // On transient Spotify audio-key rate-limit (code 2), retry once after short backoff
    if (err.code === 2 && !this.activeTrackRetried && !this.activeTrackStarted) {
      this.activeTrackRetried = true;
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        if (this.queueSessionId !== sessionId || this.activeMode !== 'queue_track') return;
        this.lastPlaySentAt = Date.now();
        void this.deps.client.play({ uri: targetUri, paused: false }).catch(() => {
          if (this.queueSessionId === sessionId) {
            this.teardownActiveStream(true);
          }
        });
      }, this.code2RetryDelayMs);
      this.retryTimer.unref?.();
      return;
    }

    // Already retried or non-retryable refusal -> end active stream gracefully so GuildPlayer advances to next track
    this.emit('queuePlaybackError', { guildId: this.activeGuildId, error: err.message });
    this.teardownActiveStream(true);
  }
}
