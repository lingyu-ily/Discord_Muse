import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { Readable } from 'node:stream';
import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
  type AudioPlayer,
  type AudioResource,
  type DiscordGatewayAdapterCreator,
  type VoiceConnection,
} from '@discordjs/voice';
import prism from 'prism-media';
import type { AppDatabase } from '../db/repositories.js';
import type { CacheEntry, GuildPlayerSnapshot, LoopMode, Track } from '../types/music.js';
import { buildNormalizationFilter } from './audioFilters.js';
import type { BinaryManager } from './binaryManager.js';
import type { CacheManager } from './cacheManager.js';
import { DefaultPlaylistSelector, defaultPlaylistTrackToTrack } from './defaultPlaylist.js';
import { EmptyChannelController } from './emptyChannelController.js';
import {
  PCM_CHANNELS,
  PCM_FRAME_BYTES,
  PCM_SAMPLE_RATE,
  PCM_SAMPLES_PER_FRAME,
  PcmMixerStream,
  type FadeCurve,
} from './pcmMixer.js';
import { isSpotifyTrackUrl } from './playlistUrl.js';
import type {
  ConnectCastTrackUpdate,
  QueueTrackMetadataUpdate,
  SpotifyLiveStreamHandle,
  SpotifyPlaybackCoordinator,
} from './spotifyPlayback.js';
import { isTrackAllowedInMode, type YtDlpService } from './ytdlp.js';

const MANUAL_FADE_CAP_SEC = 1.5;
const AUDIO_PLAYER_MAX_MISSED_FRAMES = 750; // 15s tolerance for FFmpeg startup, single-pass loudnorm, and HTTP reconnects

export type StartDefaultPlaylistResult =
  | 'started'
  | 'already_playing_user'
  | 'already_playing_default'
  | 'empty'
  | 'disabled'
  | 'not_connected'
  | 'no_humans';

export interface VoiceJoinTarget {
  channelId: string;
  channelName: string;
  adapterCreator: DiscordGatewayAdapterCreator;
  humanCount: number;
}

interface ResolvedTrackInput {
  inputSource: string;
  isLocalFile: boolean;
  cachedEntry: CacheEntry | null;
  spotifyStream?: SpotifyLiveStreamHandle;
}

interface StartFadeOptions {
  fadeInSec?: number;
  fadeInCurve?: FadeCurve;
  startPaused?: boolean;
  expectedGen?: number;
}

export class GuildPlayer extends EventEmitter {
  private readonly audioPlayer: AudioPlayer;
  private connection: VoiceConnection | null = null;
  private currentResource: AudioResource | null = null;
  private mixer: PcmMixerStream | null = null;
  private opusEncoder: prism.opus.Encoder | null = null;
  private activeDeckId: number | null = null;

  private voiceChannelId: string | null = null;
  private voiceChannelName: string | null = null;
  private status: 'idle' | 'buffering' | 'playing' | 'paused' = 'idle';
  private currentTrack: Track | null = null;
  private queue: Track[] = [];
  private history: Track[] = [];
  private loopMode: LoopMode = 'off';
  private volume: number;

  private seekOffsetSec = 0;
  private playGeneration = 0;
  private suppressNextIdle = false;
  private crossfadeInProgress = false;

  private readonly defaultSelector = new DefaultPlaylistSelector();
  private defaultPlaylistSuppressed = false;
  private consecutiveDefaultErrors = 0;
  private pendingNextDefaultKey: string | null = null;

  private spotifyConnectActive = false;
  private connectBasePositionSec = 0;
  private connectPositionUpdatedAt = 0;

  private readonly emptyController: EmptyChannelController;

  constructor(
    public readonly guildId: string,
    private readonly db: AppDatabase,
    private readonly cache: CacheManager,
    private readonly ytdlp: YtDlpService,
    private readonly binaries: BinaryManager,
    private readonly spotifyPlayback: SpotifyPlaybackCoordinator | null = null,
  ) {
    super();

    const settings = this.db.getGuildSettings(guildId);
    this.volume = settings.defaultVolume;

    // Restore persisted queue across restarts (idle until user joins/plays)
    const persisted = this.db.loadGuildQueue(guildId);
    if (persisted) {
      this.loopMode = persisted.loopMode;
      this.volume = persisted.volume;
      const restoredTracks: Track[] = [];
      if (persisted.currentTrack) restoredTracks.push(persisted.currentTrack);
      restoredTracks.push(...persisted.queue);
      this.queue = restoredTracks.map((t) => {
        const st = this.cache.getTrackCacheStatus(t.trackKey);
        return { ...t, cacheState: st.state, cacheProgress: st.progress };
      });
    }

    this.audioPlayer = createAudioPlayer({
      behaviors: {
        noSubscriber: NoSubscriberBehavior.Pause,
        maxMissedFrames: AUDIO_PLAYER_MAX_MISSED_FRAMES,
      },
    });

    this.emptyController = new EmptyChannelController(
      () => {
        const s = this.db.getGuildSettings(this.guildId);
        return {
          timeoutSec: s.emptyChannelTimeoutSec,
          autoResumeOnRejoin: s.autoResumeOnRejoin,
        };
      },
      {
        isPlaying: () => this.status === 'playing' || this.status === 'buffering',
        onPauseForEmpty: () => {
          this.mixer?.pauseImmediate();
          this.audioPlayer.pause(true);
          if (this.currentTrack) {
            this.status = 'paused';
          }
          this.emit('emptyPaused', {
            guildId: this.guildId,
            emptyLeaveAt: this.emptyController.getEmptyLeaveAt(),
          });
          this.emitState();
        },
        onResumeOnRejoin: () => {
          const s = this.db.getGuildSettings(this.guildId);
          if (this.mixer) {
            if (s.pauseFadeEnabled) {
              this.mixer.fadeInFromPause(s.pauseFadeSec);
            } else {
              this.mixer.resumeImmediate();
            }
          }
          this.audioPlayer.unpause();
          if (this.currentTrack) {
            this.status = 'playing';
          }
          this.emit('emptyResumed', { guildId: this.guildId });
          this.emitState();
        },
        onLeaveTimeout: () => {
          this.emit('emptyLeaveTimeout', { guildId: this.guildId });
          this.disconnect(false);
        },
        onStateChange: () => {
          this.emitState();
        },
      },
    );

    this.audioPlayer.on(AudioPlayerStatus.Playing, () => {
      if (this.activeDeckId !== null) {
        this.consecutiveDefaultErrors = 0;
      }
      if (this.emptyController.isPausedByEmptyChannel()) {
        this.mixer?.pauseImmediate();
        this.audioPlayer.pause(true);
        this.status = 'paused';
      } else if (this.status !== 'paused' && this.activeDeckId !== null) {
        this.status = 'playing';
      }
      this.emitState();
    });

    this.audioPlayer.on(AudioPlayerStatus.Paused, () => {
      if (this.currentTrack) {
        this.status = 'paused';
      }
      this.emitState();
    });

    this.audioPlayer.on(AudioPlayerStatus.Idle, () => {
      if (this.suppressNextIdle) {
        this.suppressNextIdle = false;
        return;
      }
      const hadTrack = Boolean(this.currentTrack);
      const hadActiveDeck = this.activeDeckId !== null;
      this.destroyMixerSession();
      // Only treat Idle as track completion when a deck was actively playing currentTrack.
      // While resolving/buffering a track (activeDeckId === null), attachResolvedTrackToMixer()
      // will recreate the mixer session cleanly once input resolution finishes.
      if (hadTrack && hadActiveDeck) {
        void this.handleTrackFinished();
      }
    });

    this.audioPlayer.on('error', (err) => {
      console.error(`[GuildPlayer ${this.guildId}] AudioPlayer 錯誤:`, err.message);
      const hadActiveDeck = this.activeDeckId !== null;
      if (hadActiveDeck && this.currentTrack?.defaultPlaylistId === this.db.activeDefaultPlaylistId(this.guildId)) {
        this.consecutiveDefaultErrors++;
      }
      this.destroyMixerSession();
      if (hadActiveDeck) {
        void this.handleTrackFinished();
      }
    });
  }

  getProtectedTrackKeys(): string[] {
    const keys: string[] = [];
    if (this.currentTrack) keys.push(this.currentTrack.trackKey);
    for (const t of this.queue) keys.push(t.trackKey);
    if (this.pendingNextDefaultKey) keys.push(this.pendingNextDefaultKey);
    return keys;
  }

  getVoiceChannelId(): string | null {
    return this.voiceChannelId;
  }

  getCurrentTrack(): Track | null {
    return this.currentTrack;
  }

  getQueue(): Track[] {
    return [...this.queue];
  }

  getPositionSec(): number {
    if (!this.currentTrack) return 0;
    if (this.spotifyConnectActive) {
      const elapsed =
        this.status === 'playing' && this.connectPositionUpdatedAt > 0
          ? (Date.now() - this.connectPositionUpdatedAt) / 1000
          : 0;
      const pos = Math.floor(this.connectBasePositionSec + elapsed);
      return this.currentTrack.durationSec > 0
        ? Math.min(this.currentTrack.durationSec, Math.max(0, pos))
        : Math.max(0, pos);
    }
    const playedMs = this.mixer?.getPrimaryPlayedMs() ?? 0;
    const pos = Math.floor(this.seekOffsetSec + playedMs / 1000);
    if (this.currentTrack.durationSec > 0) {
      return Math.min(this.currentTrack.durationSec, pos);
    }
    return Math.max(0, pos);
  }

  getSnapshot(): GuildPlayerSnapshot {
    const settings = this.db.getGuildSettings(this.guildId);
    const syncTrack = (t: Track): Track => {
      const st = this.cache.getTrackCacheStatus(t.trackKey);
      return { ...t, cacheState: st.state, cacheProgress: st.progress };
    };

    const activePlaylist = this.db.getDefaultPlaylist(this.guildId);

    return {
      guildId: this.guildId,
      voiceChannelId: this.voiceChannelId,
      voiceChannelName: this.voiceChannelName,
      humanCount: this.emptyController.getHumanCount(),
      status: this.status,
      pausedByEmptyChannel: this.emptyController.isPausedByEmptyChannel(),
      emptyLeaveAt: this.emptyController.getEmptyLeaveAt(),
      currentTrack: this.currentTrack ? syncTrack(this.currentTrack) : null,
      positionSec: this.getPositionSec(),
      durationSec: this.currentTrack?.durationSec ?? 0,
      volume: this.volume,
      normalizeVolume: settings.normalizeVolume,
      normalizeTargetLufs: settings.normalizeTargetLufs,
      loopMode: this.loopMode,
      queue: this.queue.map(syncTrack),
      historyCount: this.history.length,
      playingDefaultPlaylist: Boolean(this.currentTrack?.isDefaultPlaylist),
      defaultPlaylistEnabled: settings.defaultPlaylistEnabled,
      defaultPlaylistMode: settings.defaultPlaylistMode,
      activeDefaultPlaylistId: activePlaylist.id,
      activeDefaultPlaylistName: activePlaylist.name,
      defaultPlaylistCount: activePlaylist.trackCount,
      defaultPlaylistSuppressed: this.defaultPlaylistSuppressed,
      pauseFadeEnabled: settings.pauseFadeEnabled,
      pauseFadeSec: settings.pauseFadeSec,
      trackFadeEnabled: settings.trackFadeEnabled,
      trackFadeMode: settings.trackFadeMode,
      trackFadeSec: settings.trackFadeSec,
      playbackSourceMode: settings.playbackSourceMode,
      spotifyConnectActive: this.spotifyConnectActive,
      updatedAt: Date.now(),
    };
  }

  private isSpotifyTrack(track: Pick<Track, 'source' | 'url' | 'trackKey'> | null): boolean {
    if (!track) return false;
    return (
      track.source.toLowerCase() === 'spotify' ||
      track.trackKey.startsWith('sp_') ||
      isSpotifyTrackUrl(track.url)
    );
  }

  private listAllowedDefaultTracks() {
    const settings = this.db.getGuildSettings(this.guildId);
    return this.db
      .listDefaultPlaylistTracks(this.guildId)
      .filter((t) => isTrackAllowedInMode(t, settings.playbackSourceMode));
  }

  isSpotifyConnectActive(): boolean {
    return this.spotifyConnectActive;
  }

  async startSpotifyConnectMode(): Promise<void> {
    if (!this.connection) {
      throw new Error('機器人尚未加入語音頻道，請先加入語音頻道後再開啟 Spotify Connect 投放。');
    }
    if (!this.spotifyPlayback) {
      throw new Error('Spotify 直連播放模組未啟用。');
    }

    this.playGeneration++;
    this.suppressNextIdle = true;
    this.crossfadeInProgress = false;
    this.pendingNextDefaultKey = null;
    this.mixer?.clearAllDecks();
    this.activeDeckId = null;
    this.currentTrack = null;
    this.seekOffsetSec = 0;

    const handle = await this.spotifyPlayback.bindConnectGuild(this.guildId);
    this.spotifyConnectActive = true;
    this.connectBasePositionSec = 0;
    this.connectPositionUpdatedAt = Date.now();

    const { stdout, cleanup } = this.spawnFfmpegForInput(
      {
        inputSource: 'pipe:0',
        isLocalFile: false,
        cachedEntry: null,
        spotifyStream: handle,
      },
      0,
    );

    const mixer = this.ensureMixerSession();
    mixer.setHoldOpenWhileBuffering(true);
    const shouldPause = this.emptyController.getHumanCount() === 0;
    if (shouldPause) {
      mixer.pauseImmediate();
      this.audioPlayer.pause(true);
      this.status = 'paused';
    } else {
      mixer.resumeImmediate();
      this.audioPlayer.unpause();
      this.status = 'idle';
    }

    this.activeDeckId = mixer.setPrimaryDeck({
      stream: stdout,
      durationSec: 0,
      seekOffsetSec: 0,
      cleanup,
    });
    this.emitState();
  }

  stopSpotifyConnectMode(releaseCoordinator = true): void {
    if (!this.spotifyConnectActive) return;
    this.spotifyConnectActive = false;
    this.connectBasePositionSec = 0;
    this.connectPositionUpdatedAt = 0;
    this.playGeneration++;
    this.suppressNextIdle = true;
    this.audioPlayer.stop(true);
    this.destroyMixerSession();
    if (this.currentTrack?.requesterId === 'spotify-connect') {
      this.currentTrack = null;
    }
    this.status = 'idle';
    this.seekOffsetSec = 0;
    if (releaseCoordinator) {
      this.spotifyPlayback?.unbindConnectGuild(this.guildId);
    }
    this.emitState();
  }

  handleSpotifyConnectTrack(update: ConnectCastTrackUpdate): void {
    if (!this.spotifyConnectActive) return;
    this.currentTrack = update.track;
    this.connectBasePositionSec = update.positionSec;
    this.connectPositionUpdatedAt = Date.now();
    this.emitState();
  }

  handleSpotifyConnectPlaying(): void {
    if (!this.spotifyConnectActive) return;
    if (this.status !== 'playing') {
      this.connectPositionUpdatedAt = Date.now();
    }
    if (this.emptyController.getHumanCount() > 0) {
      this.mixer?.resumeImmediate();
      this.audioPlayer.unpause();
      this.status = 'playing';
    }
    this.emitState();
  }

  handleSpotifyConnectPaused(): void {
    if (!this.spotifyConnectActive) return;
    this.connectBasePositionSec = this.getPositionSec();
    this.connectPositionUpdatedAt = Date.now();
    this.status = 'paused';
    this.emitState();
  }

  handleSpotifyConnectSeek(positionSec: number): void {
    if (!this.spotifyConnectActive) return;
    this.connectBasePositionSec = Math.max(0, positionSec);
    this.connectPositionUpdatedAt = Date.now();
    this.emitState();
  }

  handleSpotifyConnectStopped(): void {
    if (!this.spotifyConnectActive) return;
    this.currentTrack = null;
    this.connectBasePositionSec = 0;
    this.connectPositionUpdatedAt = 0;
    this.status = 'idle';
    this.emitState();
  }

  handleSpotifyQueueTrackMetadata(update: QueueTrackMetadataUpdate): void {
    if (!this.currentTrack || this.currentTrack.trackKey !== update.trackKey) return;
    let changed = false;
    if (update.thumbnail && this.currentTrack.thumbnail !== update.thumbnail) {
      this.currentTrack.thumbnail = update.thumbnail;
      changed = true;
    }
    if (update.durationSec > 0 && this.currentTrack.durationSec === 0) {
      this.currentTrack.durationSec = update.durationSec;
      changed = true;
    }
    if (changed) {
      this.emitState();
    }
  }

  private hasEnabledDefaultPlaylist(): boolean {
    const settings = this.db.getGuildSettings(this.guildId);
    if (!settings.defaultPlaylistEnabled) return false;
    return this.listAllowedDefaultTracks().length > 0;
  }

  private canAutoStartDefaultPlaylist(): boolean {
    return !this.defaultPlaylistSuppressed && this.hasEnabledDefaultPlaylist();
  }

  private shouldRepeatTrack(track: Track): boolean {
    // Keep loop mode, but let a track from the previous playlist finish just once.
    return this.loopMode === 'track' &&
      (!track.isDefaultPlaylist || track.defaultPlaylistId === this.db.activeDefaultPlaylistId(this.guildId));
  }

  private hasNextTrack(): boolean {
    if (this.currentTrack && this.shouldRepeatTrack(this.currentTrack)) return true;
    if (this.queue.length > 0) return true;
    if (this.loopMode === 'queue' && this.currentTrack && !this.currentTrack.isDefaultPlaylist) {
      return true;
    }
    const settings = this.db.getGuildSettings(this.guildId);
    if (
      !this.defaultPlaylistSuppressed &&
      settings.defaultPlaylistEnabled &&
      this.emptyController.getHumanCount() > 0
    ) {
      const count = this.listAllowedDefaultTracks().length;
      if (count > 0 && this.consecutiveDefaultErrors < Math.min(count, 5)) {
        return true;
      }
    }
    return false;
  }

  private getEffectiveTrackFadeSec(configuredSec: number, durationSec: number): number {
    const base = Math.max(0.1, Math.min(15, configuredSec));
    if (durationSec > 0) {
      return Math.min(base, Math.max(0.2, durationSec * 0.4));
    }
    return base;
  }

  private getApproachingEndLeadSec(): number {
    const settings = this.db.getGuildSettings(this.guildId);
    if (!settings.trackFadeEnabled || !this.currentTrack || this.status !== 'playing') {
      return 0;
    }
    if (!this.hasNextTrack()) {
      return 0;
    }
    return this.getEffectiveTrackFadeSec(settings.trackFadeSec, this.currentTrack.durationSec);
  }

  private ensureMixerSession(): PcmMixerStream {
    if (this.mixer && !this.mixer.destroyed && this.currentResource) {
      return this.mixer;
    }

    this.destroyMixerSession();

    const mixer = new PcmMixerStream(this.volume / 100, {
      getApproachingEndLeadSec: () => this.getApproachingEndLeadSec(),
      onPrimaryApproachingEnd: (deckId, remainingSec) => {
        void this.handlePrimaryApproachingEnd(deckId, remainingSec);
      },
      onPrimaryEnded: (deckId) => {
        void this.handlePrimaryEnded(deckId);
      },
      onAllDecksIdle: () => {
        this.handleAllDecksIdle();
      },
    });

    const encoder = new prism.opus.Encoder({
      rate: PCM_SAMPLE_RATE,
      channels: PCM_CHANNELS,
      frameSize: PCM_SAMPLES_PER_FRAME,
      readableHighWaterMark: 2,
      writableHighWaterMark: PCM_FRAME_BYTES,
    } as ConstructorParameters<typeof prism.opus.Encoder>[0]);

    mixer.on('error', (err) => {
      console.warn(`[PcmMixer ${this.guildId}] stream error:`, err.message);
    });
    encoder.on('error', (err) => {
      console.warn(`[OpusEncoder ${this.guildId}] stream error:`, err.message);
    });

    mixer.pipe(encoder);

    const resource = createAudioResource(encoder, {
      inputType: StreamType.Opus,
      silencePaddingFrames: 5,
    });

    this.mixer = mixer;
    this.opusEncoder = encoder;
    this.currentResource = resource;
    this.suppressNextIdle = false;
    this.audioPlayer.play(resource);

    return mixer;
  }

  private destroyMixerSession(): void {
    this.activeDeckId = null;
    this.crossfadeInProgress = false;

    if (this.mixer) {
      try {
        this.mixer.unpipe();
      } catch {
        // ignore
      }
      try {
        this.mixer.destroy();
      } catch {
        // ignore
      }
      this.mixer = null;
    }
    if (this.opusEncoder) {
      try {
        this.opusEncoder.destroy();
      } catch {
        // ignore
      }
      this.opusEncoder = null;
    }
    this.currentResource = null;
  }

  private handleAllDecksIdle(): void {
    if (!this.currentTrack && this.status !== 'buffering') {
      this.suppressNextIdle = true;
      this.audioPlayer.stop(true);
      this.destroyMixerSession();
      this.status = 'idle';
      this.emitState();
    }
  }

  async join(target: VoiceJoinTarget): Promise<void> {
    this.defaultPlaylistSuppressed = false;
    this.consecutiveDefaultErrors = 0;

    if (
      this.connection &&
      this.voiceChannelId === target.channelId &&
      this.connection.state.status !== VoiceConnectionStatus.Destroyed
    ) {
      this.voiceChannelName = target.channelName;
      this.emptyController.setConnected(true, target.humanCount);
      if (
        !this.currentTrack &&
        target.humanCount > 0 &&
        (this.queue.length > 0 || this.canAutoStartDefaultPlaylist())
      ) {
        void this.playNext();
      }
      return;
    }

    const oldChannelId = this.voiceChannelId;
    if (this.connection && this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
      try {
        // The next join moves the bot directly. A separate gateway leave would
        // deliver a disconnect event while the replacement is connecting.
        this.connection.destroy(false);
      } catch {
        // ignore
      }
    }

    const connection = joinVoiceChannel({
      channelId: target.channelId,
      guildId: this.guildId,
      adapterCreator: target.adapterCreator,
      selfDeaf: true,
      selfMute: false,
    });
    connection.on('error', (err) => {
      console.error(
        `[VoiceConnection guild=${this.guildId} channel=${target.channelId} state=${connection.state.status}]`,
        err.message,
      );
    });

    this.connection = connection;
    this.voiceChannelId = target.channelId;
    this.voiceChannelName = target.channelName;
    this.emptyController.beginConnection(target.humanCount);

    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch {
        if (this.connection === connection) {
          this.handleExternalDisconnect();
        }
      }
    });

    connection.on(VoiceConnectionStatus.Destroyed, () => {
      if (this.connection === connection) {
        this.connection = null;
      }
    });

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 15_000);
    } catch (err) {
      if (this.connection === connection) {
        this.disconnect(false);
      }
      throw new Error(`無法連線至語音頻道：${(err as Error).message}`);
    }
    if (this.connection !== connection) {
      throw new Error('加入語音頻道的請求已取消');
    }

    connection.subscribe(this.audioPlayer);
    const humanCount = this.emptyController.getHumanCount();
    this.emptyController.setConnected(true, humanCount);

    if (oldChannelId && oldChannelId !== target.channelId) {
      this.emit('voiceChannelLeft', { guildId: this.guildId, channelId: oldChannelId });
    }
    this.emitState();

    // If queue has restored tracks or default playlist is enabled, auto-start if humans are present
    if (
      !this.currentTrack &&
      humanCount > 0 &&
      (this.queue.length > 0 || this.canAutoStartDefaultPlaylist())
    ) {
      void this.playNext();
    }
  }

  disconnect(clearQueue = false): void {
    const prevChannelId = this.voiceChannelId;
    this.playGeneration++;
    this.suppressNextIdle = true;
    const wasConnectCast = this.spotifyConnectActive;
    this.spotifyConnectActive = false;
    this.connectBasePositionSec = 0;
    this.connectPositionUpdatedAt = 0;
    this.spotifyPlayback?.releaseGuild(this.guildId, true);
    this.audioPlayer.stop(true);
    this.destroyMixerSession();
    this.pendingNextDefaultKey = null;

    if (clearQueue) {
      this.queue = [];
      this.currentTrack = null;
    } else if (this.currentTrack) {
      // Put user-requested track back at top of queue; never pollute user queue with default/connect tracks
      if (!this.currentTrack.isDefaultPlaylist && !wasConnectCast && this.currentTrack.requesterId !== 'spotify-connect') {
        this.queue.unshift(this.currentTrack);
      }
      this.currentTrack = null;
    }

    this.status = 'idle';
    this.seekOffsetSec = 0;

    if (this.connection) {
      try {
        if (this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
          this.connection.destroy();
        }
      } catch {
        // ignore
      }
      this.connection = null;
    }

    this.voiceChannelId = null;
    this.voiceChannelName = null;
    this.emptyController.setConnected(false, 0);
    this.persistQueue();

    if (prevChannelId) {
      this.emit('voiceChannelLeft', { guildId: this.guildId, channelId: prevChannelId });
    }
    this.emitState();
  }

  handleExternalDisconnect(): void {
    this.disconnect(false);
  }

  updateVoiceChannelMembers(humanCount: number, channelName?: string): void {
    if (channelName) this.voiceChannelName = channelName;
    const prevHumans = this.emptyController.getHumanCount();
    this.emptyController.updateHumanCount(humanCount);
    if (
      prevHumans === 0 &&
      humanCount > 0 &&
      this.connection &&
      !this.currentTrack &&
      this.status === 'idle' &&
      (this.queue.length > 0 || this.canAutoStartDefaultPlaylist())
    ) {
      void this.playNext();
    }
  }

  enqueue(tracks: Track[], playNow = false): { added: Track[]; rejectedCount: number } {
    const settings = this.db.getGuildSettings(this.guildId);
    const available = Math.max(0, settings.maxQueueSize - this.queue.length);
    const accepted = tracks.slice(0, available);
    const rejectedCount = tracks.length - accepted.length;

    if (accepted.length > 0) {
      this.defaultPlaylistSuppressed = false;
      this.consecutiveDefaultErrors = 0;
      if (this.spotifyConnectActive) {
        // Exit Spotify Connect cast mode smoothly when a user enqueues tracks into the bot queue
        this.stopSpotifyConnectMode(true);
      }
    }

    if (playNow) {
      this.queue.unshift(...accepted);
    } else {
      this.queue.push(...accepted);
    }

    // Trigger immediate background pre-caching for queued tracks
    this.cache.schedulePreCache(accepted, playNow ? 1 : 10);
    this.persistQueue();

    if (!this.currentTrack && this.connection && this.queue.length > 0) {
      void this.playNext();
    } else if (
      accepted.length > 0 &&
      this.connection &&
      this.currentTrack?.isDefaultPlaylist &&
      settings.defaultPlaylistInterruptOnRequest
    ) {
      // Interrupt default playlist when configured to prioritize user requests
      void this.transitionToNextManual(() => {
        this.pendingNextDefaultKey = null;
      });
    } else {
      this.emitState();
    }

    return { added: accepted, rejectedCount };
  }

  private consumeNextTrackForPlay(): Track | null {
    const next = this.queue.shift();
    if (next) {
      this.pendingNextDefaultKey = null;
      if (this.queue.length > 0) {
        this.cache.schedulePreCache(this.queue.slice(0, 3), 2);
      }
      return next;
    }

    const settings = this.db.getGuildSettings(this.guildId);
    if (
      !this.defaultPlaylistSuppressed &&
      settings.defaultPlaylistEnabled &&
      this.emptyController.getHumanCount() > 0
    ) {
      const defaultTracks = this.listAllowedDefaultTracks();
      if (defaultTracks.length > 0) {
        const errorLimit = Math.min(defaultTracks.length, 5);
        if (this.consecutiveDefaultErrors >= errorLimit) {
          this.pendingNextDefaultKey = null;
          this.emit('defaultPlaylistErrorLimit', {
            guildId: this.guildId,
            errorCount: this.consecutiveDefaultErrors,
          });
          return null;
        }

        const picked = this.defaultSelector.consumeNext(
          defaultTracks,
          settings.defaultPlaylistMode,
        );
        if (picked) {
          const track = defaultPlaylistTrackToTrack(picked);
          const cacheSt = this.cache.getTrackCacheStatus(track.trackKey);
          track.cacheState = cacheSt.state;
          track.cacheProgress = cacheSt.progress;

          const upcoming = this.defaultSelector.peekNext(
            defaultTracks,
            settings.defaultPlaylistMode,
          );
          if (upcoming && upcoming.trackKey !== track.trackKey) {
            this.pendingNextDefaultKey = upcoming.trackKey;
            this.cache.schedulePreCache([defaultPlaylistTrackToTrack(upcoming)], 8);
          } else {
            this.pendingNextDefaultKey = null;
          }

          return track;
        }
      }
    }

    this.pendingNextDefaultKey = null;
    return null;
  }

  private peekNextTrackCandidate(finished: Track): {
    track: Track;
    source: 'loop_track' | 'queue' | 'loop_queue_self' | 'default_playlist';
  } | null {
    if (this.shouldRepeatTrack(finished)) {
      return { track: { ...finished }, source: 'loop_track' };
    }
    if (this.queue.length > 0) {
      return { track: this.queue[0], source: 'queue' };
    }
    if (this.loopMode === 'queue' && !finished.isDefaultPlaylist) {
      return { track: { ...finished }, source: 'loop_queue_self' };
    }
    const settings = this.db.getGuildSettings(this.guildId);
    if (
      !this.defaultPlaylistSuppressed &&
      settings.defaultPlaylistEnabled &&
      this.emptyController.getHumanCount() > 0
    ) {
      const defaultTracks = this.listAllowedDefaultTracks();
      if (defaultTracks.length > 0) {
        const errorLimit = Math.min(defaultTracks.length, 5);
        if (this.consecutiveDefaultErrors < errorLimit) {
          const upcoming = this.defaultSelector.peekNext(
            defaultTracks,
            settings.defaultPlaylistMode,
          );
          if (upcoming) {
            const track = defaultPlaylistTrackToTrack(upcoming);
            const cacheSt = this.cache.getTrackCacheStatus(track.trackKey);
            track.cacheState = cacheSt.state;
            track.cacheProgress = cacheSt.progress;
            return { track, source: 'default_playlist' };
          }
        }
      }
    }
    return null;
  }

  async playNext(fadeOptions: StartFadeOptions = {}): Promise<void> {
    if (!this.connection) {
      this.status = 'idle';
      this.emitState();
      return;
    }

    const next = this.consumeNextTrackForPlay();
    if (next) {
      this.currentTrack = next;
      this.seekOffsetSec = 0;
      this.persistQueue();
      await this.startStreamForCurrent(0, fadeOptions);
      return;
    }

    this.pendingNextDefaultKey = null;
    this.currentTrack = null;
    this.seekOffsetSec = 0;
    this.persistQueue();

    if (this.mixer?.hasActiveAudio()) {
      // Allow any fading-out decks (e.g. skip on last song) to complete their tail cleanly
      this.mixer.setHoldOpenWhileBuffering(false);
      this.emitState();
    } else {
      this.suppressNextIdle = true;
      this.audioPlayer.stop(true);
      this.destroyMixerSession();
      this.status = 'idle';
      this.emitState();
    }
  }

  private async resolveTrackInput(
    track: Track,
    expectedGen: number,
    cacheWaitMs = 12_000,
    seekSec = 0,
  ): Promise<{ ok: true; data: ResolvedTrackInput } | { ok: false; cancelled: boolean; error?: string }> {
    const settings = this.db.getGuildSettings(this.guildId);
    if (!isTrackAllowedInMode(track, settings.playbackSourceMode)) {
      return {
        ok: false,
        cancelled: false,
        error: `曲目「${track.title}」的來源與目前伺服器模式 (${settings.playbackSourceMode}) 不相容，已略過。`,
      };
    }

    if (this.isSpotifyTrack(track)) {
      if (!this.spotifyPlayback) {
        return {
          ok: false,
          cancelled: false,
          error: 'Spotify 直連播放模組未啟用。',
        };
      }
      try {
        const spotifyStream = this.spotifyPlayback.prepareTrackForGuild(
          this.guildId,
          track.url,
          seekSec,
        );
        if (expectedGen !== this.playGeneration) {
          spotifyStream.cleanup();
          return { ok: false, cancelled: true };
        }
        return {
          ok: true,
          data: {
            inputSource: 'pipe:0',
            isLocalFile: false,
            cachedEntry: null,
            spotifyStream,
          },
        };
      } catch (err) {
        return { ok: false, cancelled: false, error: (err as Error).message };
      }
    }

    let cachedEntry = this.cache.getCachedEntry(track.trackKey);
    if (!cachedEntry && cacheWaitMs > 0) {
      cachedEntry = await this.cache.ensureCached(track, cacheWaitMs);
    }
    if (expectedGen !== this.playGeneration) {
      return { ok: false, cancelled: true };
    }

    if (cachedEntry) {
      this.cache.touchCachedEntry(track.trackKey);
      return {
        ok: true,
        data: {
          inputSource: cachedEntry.filePath,
          isLocalFile: true,
          cachedEntry,
        },
      };
    }

    try {
      const inputSource = await this.ytdlp.getDirectStreamUrl(track.url);
      if (expectedGen !== this.playGeneration) {
        return { ok: false, cancelled: true };
      }
      return {
        ok: true,
        data: {
          inputSource,
          isLocalFile: false,
          cachedEntry: null,
        },
      };
    } catch (err) {
      return { ok: false, cancelled: false, error: (err as Error).message };
    }
  }

  private spawnFfmpegForInput(
    resolved: ResolvedTrackInput,
    seekSec: number,
  ): { stdout: Readable; cleanup: () => void } {
    const settings = this.db.getGuildSettings(this.guildId);
    const normFilter = buildNormalizationFilter({
      enabled: settings.normalizeVolume,
      targetLufs: settings.normalizeTargetLufs,
      loudness: resolved.cachedEntry?.loudness ?? null,
    });

    const ffmpegArgs: string[] = ['-hide_banner', '-loglevel', 'error'];
    const isSpotifyLive = Boolean(resolved.spotifyStream);
    if (isSpotifyLive) {
      // go-librespot pipe backend outputs signed 16-bit little-endian stereo PCM at 44100Hz
      ffmpegArgs.push('-f', 's16le', '-ar', '44100', '-ac', '2', '-i', 'pipe:0');
    } else {
      if (!resolved.isLocalFile) {
        ffmpegArgs.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5');
      }
      if (seekSec > 0) {
        ffmpegArgs.push('-ss', String(seekSec));
      }
      ffmpegArgs.push('-i', resolved.inputSource, '-vn');
    }
    if (normFilter) {
      ffmpegArgs.push('-af', normFilter);
    }
    ffmpegArgs.push('-f', 's16le', '-ar', String(PCM_SAMPLE_RATE), '-ac', String(PCM_CHANNELS), 'pipe:1');

    const ffmpegBin = this.binaries.resolveFfmpeg();
    const proc = spawn(ffmpegBin, ffmpegArgs, {
      stdio: [isSpotifyLive ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    if (isSpotifyLive && resolved.spotifyStream && proc.stdin) {
      proc.stdin.on('error', () => {
        // ignore EPIPE when ffmpeg exits cleanly or is torn down
      });
      resolved.spotifyStream.stream.pipe(proc.stdin);
    }

    proc.stderr?.on('data', (chunk: Buffer) => {
      const msg = chunk.toString('utf8').trim();
      if (msg) {
        console.warn(`[FFmpeg ${this.guildId}] ${msg}`);
      }
    });

    let killed = false;
    const cleanup = () => {
      if (killed) return;
      killed = true;
      try {
        resolved.spotifyStream?.cleanup();
      } catch {
        // ignore
      }
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    };

    return { stdout: proc.stdout!, cleanup };
  }

  private attachResolvedTrackToMixer(
    track: Track,
    resolved: ResolvedTrackInput,
    seekSec: number,
    options: StartFadeOptions = {},
  ): void {
    const { stdout, cleanup } = this.spawnFfmpegForInput(resolved, seekSec);
    const mixer = this.ensureMixerSession();

    const shouldPauseImmediately =
      Boolean(options.startPaused) || this.emptyController.getHumanCount() === 0;

    if (shouldPauseImmediately) {
      mixer.pauseImmediate();
    } else if (mixer.getPauseState() !== 'playing') {
      mixer.resumeImmediate();
      this.audioPlayer.unpause();
    }

    const effectiveFadeInSec =
      !shouldPauseImmediately && (options.fadeInSec ?? 0) > 0
        ? this.getEffectiveTrackFadeSec(options.fadeInSec!, track.durationSec)
        : 0;

    this.activeDeckId = mixer.setPrimaryDeck({
      stream: stdout,
      durationSec: track.durationSec,
      seekOffsetSec: seekSec,
      fadeInSec: effectiveFadeInSec,
      fadeInCurve: options.fadeInCurve ?? 'cosine',
      cleanup,
    });
    this.consecutiveDefaultErrors = 0;

    if (this.emptyController.getHumanCount() === 0) {
      this.audioPlayer.pause(true);
      this.status = 'paused';
      this.emptyController.updateHumanCount(0);
    } else if (options.startPaused) {
      this.audioPlayer.pause(true);
      this.status = 'paused';
    } else {
      this.status = 'playing';
    }
    this.emitState();
  }

  private async startStreamForCurrent(
    seekSec: number,
    options: StartFadeOptions = {},
  ): Promise<void> {
    const track = this.currentTrack;
    if (!track || !this.connection) return;

    const gen = options.expectedGen ?? ++this.playGeneration;
    this.seekOffsetSec = Math.max(0, Math.floor(seekSec));

    if (this.mixer && !this.mixer.destroyed) {
      this.mixer.setHoldOpenWhileBuffering(true);
      if (!this.mixer.hasActiveAudio()) {
        this.status = 'buffering';
      }
    } else {
      this.status = 'buffering';
    }
    this.emitState();

    const result = await this.resolveTrackInput(track, gen, 12_000, this.seekOffsetSec);
    if (!result.ok) {
      if (result.cancelled) return;
      await this.handleTrackResolveFailure(track, gen, result.error ?? '未知播放錯誤');
      return;
    }

    if (gen !== this.playGeneration) return;
    this.attachResolvedTrackToMixer(track, result.data, this.seekOffsetSec, options);

    // For live Spotify tracks, trigger go-librespot /player/play AFTER FFmpeg & PcmMixer are draining the FIFO
    if (result.data.spotifyStream?.startPlayback) {
      try {
        await result.data.spotifyStream.startPlayback();
      } catch (err) {
        if (gen !== this.playGeneration) return;
        this.mixer?.clearAllDecks();
        this.activeDeckId = null;
        await this.handleTrackResolveFailure(track, gen, (err as Error).message);
      }
    }
  }

  private async handleTrackResolveFailure(
    track: Track,
    gen: number,
    errorMessage: string,
  ): Promise<void> {
    console.error(`[GuildPlayer ${this.guildId}] 無法播放 ${track.title}:`, errorMessage);
    if (track.defaultPlaylistId === this.db.activeDefaultPlaylistId(this.guildId)) {
      this.consecutiveDefaultErrors++;
    }
    this.emit('trackError', { guildId: this.guildId, track, error: errorMessage });
    if (gen === this.playGeneration) {
      await this.playNext();
    }
  }

  private async handlePrimaryApproachingEnd(deckId: number, remainingSec: number): Promise<void> {
    if (deckId !== this.activeDeckId || !this.currentTrack || this.status !== 'playing') return;
    if (this.crossfadeInProgress) return;

    const settings = this.db.getGuildSettings(this.guildId);
    if (!settings.trackFadeEnabled || !this.hasNextTrack()) return;

    const effectiveFadeSec = this.getEffectiveTrackFadeSec(
      settings.trackFadeSec,
      this.currentTrack.durationSec,
    );
    const actualFadeOutSec = Math.min(effectiveFadeSec, Math.max(0.3, remainingSec));

    if (
      settings.trackFadeMode === 'sequential' ||
      this.isSpotifyTrack(this.currentTrack)
    ) {
      const gen = this.playGeneration;
      this.mixer?.fadeOutPrimaryInPlace(actualFadeOutSec, () => {
        if (gen !== this.playGeneration || deckId !== this.activeDeckId) return;
        this.activeDeckId = null;
        void this.handleTrackFinished({
          fadeInSec: effectiveFadeSec,
          fadeInCurve: 'cosine',
        });
      });
      return;
    }

    await this.beginAutoCrossfade(deckId, effectiveFadeSec);
  }

  private async beginAutoCrossfade(fromDeckId: number, targetFadeSec: number): Promise<void> {
    const finished = this.currentTrack;
    if (!finished || !this.connection || !this.mixer) return;

    const candidate = this.peekNextTrackCandidate(finished);
    if (!candidate) return;
    if (this.isSpotifyTrack(finished) || this.isSpotifyTrack(candidate.track)) {
      return;
    }

    const gen = this.playGeneration;
    this.crossfadeInProgress = true;

    try {
      // Wait briefly for cache if downloading, bounded so crossfade stays timely
      const remainingBeforeResolve = this.mixer.getPrimaryRemainingSec() ?? targetFadeSec;
      const cacheWaitMs = Math.max(300, Math.min(2000, Math.floor((remainingBeforeResolve * 1000) / 2)));

      const resolved = await this.resolveTrackInput(candidate.track, gen, cacheWaitMs);
      if (
        !resolved.ok ||
        gen !== this.playGeneration ||
        this.activeDeckId !== fromDeckId ||
        this.status !== 'playing' ||
        !this.mixer
      ) {
        return;
      }

      // Abort pre-resolved crossfade if the upcoming track changed while resolving
      const latestCandidate = this.peekNextTrackCandidate(finished);
      if (
        !latestCandidate ||
        latestCandidate.source !== candidate.source ||
        latestCandidate.track.defaultPlaylistId !== candidate.track.defaultPlaylistId ||
        latestCandidate.track.trackKey !== candidate.track.trackKey
      ) {
        return;
      }

      // Commit transition atomically now that incoming stream source is ready
      let nextTrack: Track | null = null;
      if (candidate.source === 'loop_track') {
        nextTrack = { ...finished };
      } else {
        this.pushHistory(finished);
        if (this.loopMode === 'queue' && !finished.isDefaultPlaylist) {
          this.queue.push({ ...finished });
        }
        nextTrack = this.consumeNextTrackForPlay();
      }

      if (!nextTrack) return;

      const remainingNow = this.mixer.getPrimaryRemainingSec() ?? targetFadeSec;
      const overlapSec = Math.max(0.3, Math.min(targetFadeSec, remainingNow));

      const { stdout, cleanup } = this.spawnFfmpegForInput(resolved.data, 0);

      this.mixer.demotePrimaryToFadeOut(overlapSec, 'equal_power_out');
      this.currentTrack = nextTrack;
      this.seekOffsetSec = 0;
      this.persistQueue();

      this.activeDeckId = this.mixer.setPrimaryDeck({
        stream: stdout,
        durationSec: nextTrack.durationSec,
        seekOffsetSec: 0,
        fadeInSec: overlapSec,
        fadeInCurve: 'equal_power_in',
        cleanup,
      });

      this.emitState();
    } finally {
      this.crossfadeInProgress = false;
    }
  }

  private async handlePrimaryEnded(deckId: number): Promise<void> {
    if (deckId !== this.activeDeckId) return;
    this.activeDeckId = null;

    if (this.spotifyConnectActive) {
      // Live Spotify Connect stream ended unexpectedly; exit connect mode cleanly without advancing bot queue
      this.stopSpotifyConnectMode(true);
      return;
    }

    const settings = this.db.getGuildSettings(this.guildId);
    const fadeInOpts: StartFadeOptions =
      settings.trackFadeEnabled && this.hasNextTrack()
        ? {
            fadeInSec: settings.trackFadeSec,
            fadeInCurve: settings.trackFadeMode === 'crossfade' ? 'equal_power_in' : 'cosine',
          }
        : {};

    await this.handleTrackFinished(fadeInOpts);
  }

  private async handleTrackFinished(fadeOptions: StartFadeOptions = {}): Promise<void> {
    const finished = this.currentTrack;
    if (!finished) {
      if (!this.mixer?.hasActiveAudio()) {
        this.status = 'idle';
      }
      this.emitState();
      return;
    }

    if (this.shouldRepeatTrack(finished)) {
      const effectiveFadeIn = fadeOptions.fadeInSec
        ? this.getEffectiveTrackFadeSec(fadeOptions.fadeInSec, finished.durationSec)
        : 0;
      await this.startStreamForCurrent(0, {
        ...fadeOptions,
        fadeInSec: effectiveFadeIn,
      });
      return;
    }

    this.pushHistory(finished);
    if (this.loopMode === 'queue' && !finished.isDefaultPlaylist) {
      this.queue.push({ ...finished, id: `${finished.id}` });
    }

    await this.playNext(fadeOptions);
  }

  private pushHistory(track: Track): void {
    this.history.push(track);
    if (this.history.length > 50) {
      this.history.shift();
    }
  }

  private async transitionToNextManual(prepareNextQueue: () => void): Promise<void> {
    const settings = this.db.getGuildSettings(this.guildId);
    const canFade =
      settings.trackFadeEnabled &&
      this.status === 'playing' &&
      this.mixer !== null &&
      this.activeDeckId !== null &&
      !this.isSpotifyTrack(this.currentTrack);

    if (!canFade) {
      this.playGeneration++;
      this.crossfadeInProgress = false;
      prepareNextQueue();
      this.mixer?.clearAllDecks();
      this.activeDeckId = null;
      if (this.status === 'paused') {
        this.mixer?.resumeImmediate();
        this.audioPlayer.unpause();
      }
      await this.playNext();
      return;
    }

    const gen = ++this.playGeneration;
    this.crossfadeInProgress = false;
    prepareNextQueue();

    const manualFadeSec = Math.min(
      this.getEffectiveTrackFadeSec(settings.trackFadeSec, this.currentTrack?.durationSec ?? 0),
      MANUAL_FADE_CAP_SEC,
    );

    if (settings.trackFadeMode === 'crossfade') {
      this.mixer!.demotePrimaryToFadeOut(manualFadeSec, 'equal_power_out');
      this.activeDeckId = null;
      await this.playNext({
        fadeInSec: manualFadeSec,
        fadeInCurve: 'equal_power_in',
        expectedGen: gen,
      });
      return;
    }

    // Sequential mode: fade out current track while pre-resolving next track in parallel
    const nextTrack = this.consumeNextTrackForPlay();
    if (!nextTrack) {
      this.currentTrack = null;
      this.seekOffsetSec = 0;
      this.persistQueue();
      this.mixer!.demotePrimaryToFadeOut(manualFadeSec, 'cosine');
      this.mixer!.setHoldOpenWhileBuffering(false);
      this.activeDeckId = null;
      this.emitState();
      return;
    }

    this.activeDeckId = null;
    const fadeDone = new Promise<void>((resolve) => {
      const started = this.mixer?.fadeOutPrimaryInPlace(manualFadeSec, () => {
        if (gen === this.playGeneration && this.activeDeckId === null) {
          this.status = 'buffering';
          this.emitState();
        }
        resolve();
      });
      if (!started) {
        this.mixer?.setHoldOpenWhileBuffering(true);
        resolve();
      }
    });

    this.currentTrack = nextTrack;
    this.seekOffsetSec = 0;
    this.persistQueue();
    this.emitState();

    const resolvedPromise = this.resolveTrackInput(nextTrack, gen);
    const [, resolved] = await Promise.all([fadeDone, resolvedPromise]);
    if (gen !== this.playGeneration) return;

    if (!resolved.ok) {
      if (!resolved.cancelled) {
        await this.handleTrackResolveFailure(nextTrack, gen, resolved.error ?? '未知播放錯誤');
      }
      return;
    }

    const nextFadeInSec = Math.min(
      this.getEffectiveTrackFadeSec(settings.trackFadeSec, nextTrack.durationSec),
      MANUAL_FADE_CAP_SEC,
    );
    this.attachResolvedTrackToMixer(nextTrack, resolved.data, 0, {
      fadeInSec: nextFadeInSec,
      fadeInCurve: 'cosine',
    });
  }

  pause(options: { immediate?: boolean } = {}): boolean {
    if (this.status !== 'playing' && this.status !== 'buffering') return false;

    const settings = this.db.getGuildSettings(this.guildId);
    const shouldFade =
      !options.immediate &&
      settings.pauseFadeEnabled &&
      this.status === 'playing' &&
      this.mixer !== null &&
      this.mixer.hasActiveAudio();

    if (!shouldFade) {
      this.mixer?.pauseImmediate();
      this.audioPlayer.pause(true);
      this.status = 'paused';
      if (this.spotifyConnectActive || this.isSpotifyTrack(this.currentTrack)) {
        void this.spotifyPlayback?.pauseForGuild(this.guildId);
      }
      this.emitState();
      return true;
    }

    this.status = 'paused';
    this.emitState();

    const gen = this.playGeneration;
    this.mixer!.fadeOutForPause(settings.pauseFadeSec, () => {
      if (this.status === 'paused' && gen === this.playGeneration) {
        this.audioPlayer.pause(true);
        if (this.spotifyConnectActive || this.isSpotifyTrack(this.currentTrack)) {
          void this.spotifyPlayback?.pauseForGuild(this.guildId);
        }
      }
    });
    return true;
  }

  resume(): boolean {
    if (this.spotifyConnectActive) {
      this.emptyController.onManualResume();
      const settings = this.db.getGuildSettings(this.guildId);
      if (this.mixer) {
        if (settings.pauseFadeEnabled) {
          this.mixer.fadeInFromPause(settings.pauseFadeSec);
        } else {
          this.mixer.resumeImmediate();
        }
      }
      this.audioPlayer.unpause();
      void this.spotifyPlayback?.resumeForGuild(this.guildId);
      this.connectPositionUpdatedAt = Date.now();
      this.status = 'playing';
      this.emitState();
      return true;
    }

    if (!this.currentTrack) {
      if (this.connection && (this.queue.length > 0 || this.hasEnabledDefaultPlaylist())) {
        this.defaultPlaylistSuppressed = false;
        this.consecutiveDefaultErrors = 0;
        void this.playNext();
        return true;
      }
      return false;
    }

    this.emptyController.onManualResume();
    const settings = this.db.getGuildSettings(this.guildId);
    if (this.mixer) {
      if (settings.pauseFadeEnabled) {
        this.mixer.fadeInFromPause(settings.pauseFadeSec);
      } else {
        this.mixer.resumeImmediate();
      }
    }
    this.audioPlayer.unpause();
    if (this.isSpotifyTrack(this.currentTrack)) {
      void this.spotifyPlayback?.resumeForGuild(this.guildId);
    }
    this.status = 'playing';
    this.emitState();
    return true;
  }

  togglePause(): 'paused' | 'playing' | 'idle' {
    if (this.status === 'playing' || this.status === 'buffering') {
      this.pause();
      return 'paused';
    }
    if (
      this.status === 'paused' ||
      (!this.currentTrack &&
        this.connection &&
        (this.queue.length > 0 || this.hasEnabledDefaultPlaylist()))
    ) {
      this.resume();
      return 'playing';
    }
    return 'idle';
  }

  startDefaultPlaylist(): StartDefaultPlaylistResult {
    if (!this.connection) return 'not_connected';
    if (this.emptyController.getHumanCount() === 0) return 'no_humans';
    const settings = this.db.getGuildSettings(this.guildId);
    if (!settings.defaultPlaylistEnabled) return 'disabled';
    if (this.db.countDefaultPlaylistTracks(this.guildId) === 0) return 'empty';

    this.defaultPlaylistSuppressed = false;
    this.consecutiveDefaultErrors = 0;

    if (this.currentTrack) {
      if (this.currentTrack.isDefaultPlaylist) {
        if (this.status === 'paused') {
          this.resume();
          return 'started';
        }
        return 'already_playing_default';
      }
      return 'already_playing_user';
    }

    void this.playNext();
    return 'started';
  }

  async skip(count = 1): Promise<Track | null> {
    if (this.spotifyConnectActive) {
      const current = this.currentTrack;
      await this.spotifyPlayback?.nextForConnectGuild(this.guildId);
      return current;
    }
    if (!this.currentTrack) return null;
    const skipped = this.currentTrack;

    await this.transitionToNextManual(() => {
      this.pushHistory(skipped);
      const extraSkip = Math.max(0, Math.floor(count) - 1);
      if (extraSkip > 0) {
        const removed = this.queue.splice(0, extraSkip);
        for (const r of removed) this.pushHistory(r);
      }
    });

    return skipped;
  }

  async previous(): Promise<Track | null> {
    if (this.spotifyConnectActive) {
      const current = this.currentTrack;
      await this.spotifyPlayback?.prevForConnectGuild(this.guildId);
      return current;
    }
    // If more than 5 seconds into current track, restart current track
    if (this.currentTrack && this.getPositionSec() > 5) {
      await this.seek(0);
      return this.currentTrack;
    }

    const prev = this.history.pop();
    if (!prev) {
      if (this.currentTrack) {
        await this.seek(0);
        return this.currentTrack;
      }
      return null;
    }

    const current = this.currentTrack;
    await this.transitionToNextManual(() => {
      if (current && !current.isDefaultPlaylist) {
        this.queue.unshift(current);
      }
      this.queue.unshift(prev);
    });

    return prev;
  }

  stop(): void {
    this.playGeneration++;
    this.suppressNextIdle = true;
    this.defaultPlaylistSuppressed = true;
    this.pendingNextDefaultKey = null;
    this.spotifyConnectActive = false;
    this.connectBasePositionSec = 0;
    this.connectPositionUpdatedAt = 0;
    this.spotifyPlayback?.releaseGuild(this.guildId, true);
    this.audioPlayer.stop(true);
    this.destroyMixerSession();
    this.currentTrack = null;
    this.queue = [];
    this.status = 'idle';
    this.seekOffsetSec = 0;
    this.persistQueue();
    this.emitState();
  }

  async seek(seconds: number): Promise<boolean> {
    if (!this.currentTrack) return false;
    const target = Math.max(
      0,
      this.currentTrack.durationSec > 0
        ? Math.min(this.currentTrack.durationSec - 1, Math.floor(seconds))
        : Math.floor(seconds),
    );
    if (this.spotifyConnectActive) {
      await this.spotifyPlayback?.seekForGuild(this.guildId, target);
      this.connectBasePositionSec = target;
      this.connectPositionUpdatedAt = Date.now();
      this.emitState();
      return true;
    }
    const wasPaused = this.status === 'paused';
    this.playGeneration++;
    this.crossfadeInProgress = false;
    this.mixer?.clearAllDecks();
    this.activeDeckId = null;
    await this.startStreamForCurrent(target, { startPaused: wasPaused });
    return true;
  }

  /**
   * Seamlessly re-applies FFmpeg filters (e.g. when volume normalization is toggled)
   * at the current playback position.
   */
  async reloadAudioPipeline(): Promise<void> {
    if (!this.currentTrack || !this.connection) {
      this.emitState();
      return;
    }
    const pos = this.getPositionSec();
    await this.seek(pos);
  }

  setVolume(vol: number): number {
    const clamped = Math.max(0, Math.min(150, Math.round(vol)));
    this.volume = clamped;
    this.mixer?.setMasterVolume(clamped / 100);
    this.persistQueue();
    this.emitState();
    return clamped;
  }

  setLoopMode(mode: LoopMode): LoopMode {
    this.loopMode = mode;
    this.persistQueue();
    this.emitState();
    return mode;
  }

  cycleLoopMode(): LoopMode {
    const order: LoopMode[] = ['off', 'queue', 'track'];
    const next = order[(order.indexOf(this.loopMode) + 1) % order.length];
    return this.setLoopMode(next);
  }

  shuffleQueue(): number {
    for (let i = this.queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.queue[i], this.queue[j]] = [this.queue[j], this.queue[i]];
    }
    this.persistQueue();
    if (this.queue.length > 0) {
      this.cache.schedulePreCache(this.queue.slice(0, 3), 2);
    }
    this.emitState();
    return this.queue.length;
  }

  removeTracksByIndices(indices: number[]): Track[] {
    const uniqueDesc = [...new Set(indices)]
      .filter((i) => Number.isInteger(i) && i >= 0 && i < this.queue.length)
      .sort((a, b) => b - a);
    const removed: Track[] = [];
    for (const idx of uniqueDesc) {
      const [item] = this.queue.splice(idx, 1);
      if (item) removed.push(item);
    }
    if (removed.length > 0) {
      this.persistQueue();
      this.emitState();
    }
    return removed.reverse();
  }

  removeTracksByIds(ids: string[]): Track[] {
    const idSet = new Set(ids);
    const removed: Track[] = [];
    this.queue = this.queue.filter((t) => {
      if (idSet.has(t.id)) {
        removed.push(t);
        return false;
      }
      return true;
    });
    if (removed.length > 0) {
      this.persistQueue();
      this.emitState();
    }
    return removed;
  }

  moveTrack(fromIndex: number, toIndex: number): boolean {
    if (
      fromIndex < 0 ||
      fromIndex >= this.queue.length ||
      toIndex < 0 ||
      toIndex >= this.queue.length ||
      fromIndex === toIndex
    ) {
      return false;
    }
    const [item] = this.queue.splice(fromIndex, 1);
    this.queue.splice(toIndex, 0, item);
    this.persistQueue();
    if (toIndex < 3) {
      this.cache.schedulePreCache([item], 2);
    }
    this.emitState();
    return true;
  }

  clearQueue(): number {
    const count = this.queue.length;
    this.queue = [];
    this.persistQueue();
    this.emitState();
    return count;
  }

  onSettingsChanged(normalizationChanged = false): void {
    this.emptyController.onSettingsChanged();
    const settings = this.db.getGuildSettings(this.guildId);
    if (settings.playbackSourceMode === 'youtube' && this.spotifyConnectActive) {
      this.stopSpotifyConnectMode(true);
    }
    if (normalizationChanged) {
      void this.reloadAudioPipeline();
      return;
    }
    if (
      this.connection &&
      !this.currentTrack &&
      this.status === 'idle' &&
      this.emptyController.getHumanCount() > 0 &&
      this.canAutoStartDefaultPlaylist()
    ) {
      this.consecutiveDefaultErrors = 0;
      void this.playNext();
      return;
    }
    this.emitState();
  }

  listDefaultPlaylists() {
    return this.db.listDefaultPlaylists(this.guildId);
  }

  notifyPlaylistRenamed(): void {
    this.emitState();
  }

  selectDefaultPlaylist(playlistId: string): boolean {
    if (!this.db.setActiveDefaultPlaylist(this.guildId, playlistId)) return false;
    this.defaultSelector.reset();
    this.pendingNextDefaultKey = null;
    this.onDefaultPlaylistChanged();
    return true;
  }

  onDefaultPlaylistChanged(playlistId?: string): void {
    if (playlistId && playlistId !== this.db.activeDefaultPlaylistId(this.guildId)) return;
    this.consecutiveDefaultErrors = 0;
    if (
      this.connection &&
      !this.currentTrack &&
      this.status === 'idle' &&
      this.emptyController.getHumanCount() > 0 &&
      this.canAutoStartDefaultPlaylist()
    ) {
      void this.playNext();
      return;
    }
    this.emitState();
  }

  notifyCacheProgress(trackKey: string): void {
    const matchesCurrent = this.currentTrack?.trackKey === trackKey;
    const matchesQueue = this.queue.some((t) => t.trackKey === trackKey);
    if (matchesCurrent || matchesQueue) {
      this.emitState();
    }
  }

  dispose(): void {
    this.emptyController.dispose();
    this.disconnect(false);
  }

  private persistQueue(): void {
    // Do not persist default-playlist or Spotify Connect live tracks as user currentTrack
    const persistedCurrent =
      this.currentTrack?.isDefaultPlaylist || this.currentTrack?.requesterId === 'spotify-connect'
        ? null
        : this.currentTrack;
    this.db.saveGuildQueue(
      this.guildId,
      persistedCurrent,
      this.queue,
      this.loopMode,
      this.volume,
    );
  }

  private emitState(): void {
    this.emit('stateUpdate', this.getSnapshot());
  }
}
