import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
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
import type { AppDatabase } from '../db/repositories.js';
import type { GuildPlayerSnapshot, LoopMode, Track } from '../types/music.js';
import { buildNormalizationFilter } from './audioFilters.js';
import type { BinaryManager } from './binaryManager.js';
import type { CacheManager } from './cacheManager.js';
import { DefaultPlaylistSelector, defaultPlaylistTrackToTrack } from './defaultPlaylist.js';
import { EmptyChannelController } from './emptyChannelController.js';
import type { YtDlpService } from './ytdlp.js';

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

export class GuildPlayer extends EventEmitter {
  private readonly audioPlayer: AudioPlayer;
  private connection: VoiceConnection | null = null;
  private currentResource: AudioResource | null = null;
  private currentFfmpeg: ChildProcess | null = null;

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

  private readonly defaultSelector = new DefaultPlaylistSelector();
  private defaultPlaylistSuppressed = false;
  private consecutiveDefaultErrors = 0;
  private pendingNextDefaultKey: string | null = null;

  private readonly emptyController: EmptyChannelController;

  constructor(
    public readonly guildId: string,
    private readonly db: AppDatabase,
    private readonly cache: CacheManager,
    private readonly ytdlp: YtDlpService,
    private readonly binaries: BinaryManager,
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
      this.consecutiveDefaultErrors = 0;
      if (this.emptyController.isPausedByEmptyChannel()) {
        this.audioPlayer.pause(true);
        this.status = 'paused';
      } else {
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
      this.killFfmpeg();
      void this.handleTrackFinished();
    });

    this.audioPlayer.on('error', (err) => {
      console.error(`[GuildPlayer ${this.guildId}] AudioPlayer 錯誤:`, err.message);
      if (this.currentTrack?.isDefaultPlaylist) {
        this.consecutiveDefaultErrors++;
      }
      this.killFfmpeg();
      void this.handleTrackFinished();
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
    const playedMs = this.currentResource?.playbackDuration ?? 0;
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

    const defaultPlaylistCount = this.db.countDefaultPlaylistTracks(this.guildId);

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
      defaultPlaylistCount,
      defaultPlaylistSuppressed: this.defaultPlaylistSuppressed,
      updatedAt: Date.now(),
    };
  }

  private hasEnabledDefaultPlaylist(): boolean {
    const settings = this.db.getGuildSettings(this.guildId);
    if (!settings.defaultPlaylistEnabled) return false;
    return this.db.countDefaultPlaylistTracks(this.guildId) > 0;
  }

  private canAutoStartDefaultPlaylist(): boolean {
    return !this.defaultPlaylistSuppressed && this.hasEnabledDefaultPlaylist();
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
        this.connection.destroy();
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

    this.connection = connection;
    this.voiceChannelId = target.channelId;
    this.voiceChannelName = target.channelName;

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
      this.disconnect(false);
      throw new Error(`無法連線至語音頻道：${(err as Error).message}`);
    }

    connection.subscribe(this.audioPlayer);
    this.emptyController.setConnected(true, target.humanCount);

    if (oldChannelId && oldChannelId !== target.channelId) {
      this.emit('voiceChannelLeft', { guildId: this.guildId, channelId: oldChannelId });
    }
    this.emitState();

    // If queue has restored tracks or default playlist is enabled, auto-start if humans are present
    if (
      !this.currentTrack &&
      target.humanCount > 0 &&
      (this.queue.length > 0 || this.canAutoStartDefaultPlaylist())
    ) {
      void this.playNext();
    }
  }

  disconnect(clearQueue = false): void {
    const prevChannelId = this.voiceChannelId;
    this.playGeneration++;
    this.suppressNextIdle = true;
    this.audioPlayer.stop(true);
    this.killFfmpeg();
    this.currentResource = null;
    this.pendingNextDefaultKey = null;

    if (clearQueue) {
      this.queue = [];
      this.currentTrack = null;
    } else if (this.currentTrack) {
      // Put user-requested track back at top of queue; never pollute user queue with default playlist tracks
      if (!this.currentTrack.isDefaultPlaylist) {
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
      // Interrupt default playlist immediately when configured to prioritize user requests
      this.playGeneration++;
      this.suppressNextIdle = true;
      this.audioPlayer.stop(true);
      this.killFfmpeg();
      this.currentResource = null;
      this.pendingNextDefaultKey = null;
      void this.playNext();
    } else {
      this.emitState();
    }

    return { added: accepted, rejectedCount };
  }

  async playNext(): Promise<void> {
    if (!this.connection) {
      this.status = 'idle';
      this.emitState();
      return;
    }

    const next = this.queue.shift();
    if (next) {
      this.pendingNextDefaultKey = null;
      this.currentTrack = next;
      this.seekOffsetSec = 0;
      this.persistQueue();

      // Prioritize pre-caching upcoming 3 tracks right away
      if (this.queue.length > 0) {
        this.cache.schedulePreCache(this.queue.slice(0, 3), 2);
      }

      await this.startStreamForCurrent(0);
      return;
    }

    // Queue is empty: fall back to guild default playlist if enabled, not suppressed, and humans present
    const settings = this.db.getGuildSettings(this.guildId);
    if (
      !this.defaultPlaylistSuppressed &&
      settings.defaultPlaylistEnabled &&
      this.emptyController.getHumanCount() > 0
    ) {
      const defaultTracks = this.db.listDefaultPlaylistTracks(this.guildId);
      if (defaultTracks.length > 0) {
        const errorLimit = Math.min(defaultTracks.length, 5);
        if (this.consecutiveDefaultErrors >= errorLimit) {
          this.pendingNextDefaultKey = null;
          this.currentTrack = null;
          this.status = 'idle';
          this.seekOffsetSec = 0;
          this.persistQueue();
          this.emit('defaultPlaylistErrorLimit', {
            guildId: this.guildId,
            errorCount: this.consecutiveDefaultErrors,
          });
          this.emitState();
          return;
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

          this.currentTrack = track;
          this.seekOffsetSec = 0;
          this.persistQueue();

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

          await this.startStreamForCurrent(0);
          return;
        }
      }
    }

    this.pendingNextDefaultKey = null;
    this.currentTrack = null;
    this.status = 'idle';
    this.seekOffsetSec = 0;
    this.persistQueue();
    this.emitState();
  }

  private async startStreamForCurrent(seekSec: number): Promise<void> {
    const track = this.currentTrack;
    if (!track || !this.connection) return;

    const gen = ++this.playGeneration;
    this.status = 'buffering';
    this.seekOffsetSec = Math.max(0, Math.floor(seekSec));
    this.emitState();

    // 1. Try local persistent cache first (or wait briefly if pre-caching is finishing)
    let inputSource: string;
    let isLocalFile = false;
    let cachedEntry = this.cache.getCachedEntry(track.trackKey);

    if (!cachedEntry) {
      cachedEntry = await this.cache.ensureCached(track, 12_000);
    }
    if (gen !== this.playGeneration) return;

    if (cachedEntry) {
      this.cache.touchCachedEntry(track.trackKey);
      inputSource = cachedEntry.filePath;
      isLocalFile = true;
    } else {
      // Fallback to direct stream while background cache finishes downloading
      try {
        inputSource = await this.ytdlp.getDirectStreamUrl(track.url);
      } catch (err) {
        console.error(`[GuildPlayer ${this.guildId}] 無法播放 ${track.title}:`, (err as Error).message);
        if (track.isDefaultPlaylist) {
          this.consecutiveDefaultErrors++;
        }
        this.emit('trackError', { guildId: this.guildId, track, error: (err as Error).message });
        if (gen === this.playGeneration) {
          await this.playNext();
        }
        return;
      }
    }
    if (gen !== this.playGeneration) return;

    // 2. Build FFmpeg pipeline with optional EBU R128 loudness normalization
    const settings = this.db.getGuildSettings(this.guildId);
    const normFilter = buildNormalizationFilter({
      enabled: settings.normalizeVolume,
      targetLufs: settings.normalizeTargetLufs,
      loudness: cachedEntry?.loudness ?? null,
    });

    const ffmpegArgs: string[] = ['-hide_banner', '-loglevel', 'error'];
    if (!isLocalFile) {
      ffmpegArgs.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5');
    }
    if (this.seekOffsetSec > 0) {
      ffmpegArgs.push('-ss', String(this.seekOffsetSec));
    }
    ffmpegArgs.push('-i', inputSource, '-vn');
    if (normFilter) {
      ffmpegArgs.push('-af', normFilter);
    }
    ffmpegArgs.push('-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1');

    this.killFfmpeg();
    const ffmpegBin = this.binaries.resolveFfmpeg();
    const proc = spawn(ffmpegBin, ffmpegArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.currentFfmpeg = proc;

    proc.stderr.on('data', (chunk: Buffer) => {
      const msg = chunk.toString('utf8').trim();
      if (msg) {
        console.warn(`[FFmpeg ${this.guildId}] ${msg}`);
      }
    });

    const resource = createAudioResource(proc.stdout, {
      inputType: StreamType.Raw,
      inlineVolume: true,
    });
    resource.volume?.setVolume(this.volume / 100);
    this.currentResource = resource;

    this.suppressNextIdle = false;
    this.audioPlayer.play(resource);

    // If channel is empty right now, immediately pause!
    if (this.emptyController.getHumanCount() === 0) {
      this.audioPlayer.pause(true);
      this.status = 'paused';
      this.emptyController.updateHumanCount(0);
    } else {
      this.status = 'playing';
    }
    this.emitState();
  }

  private async handleTrackFinished(): Promise<void> {
    const finished = this.currentTrack;
    if (!finished) {
      this.status = 'idle';
      this.emitState();
      return;
    }

    if (this.loopMode === 'track') {
      await this.startStreamForCurrent(0);
      return;
    }

    this.pushHistory(finished);
    if (this.loopMode === 'queue' && !finished.isDefaultPlaylist) {
      this.queue.push({ ...finished, id: `${finished.id}` });
    }

    await this.playNext();
  }

  private pushHistory(track: Track): void {
    this.history.push(track);
    if (this.history.length > 50) {
      this.history.shift();
    }
  }

  pause(): boolean {
    if (this.status !== 'playing' && this.status !== 'buffering') return false;
    this.audioPlayer.pause(true);
    this.status = 'paused';
    this.emitState();
    return true;
  }

  resume(): boolean {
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
    this.audioPlayer.unpause();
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
    if (!this.currentTrack) return null;
    const skipped = this.currentTrack;
    this.pushHistory(skipped);

    const extraSkip = Math.max(0, Math.floor(count) - 1);
    if (extraSkip > 0) {
      const removed = this.queue.splice(0, extraSkip);
      for (const r of removed) this.pushHistory(r);
    }

    this.playGeneration++;
    this.suppressNextIdle = true;
    this.audioPlayer.stop(true);
    this.killFfmpeg();
    await this.playNext();
    return skipped;
  }

  async previous(): Promise<Track | null> {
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

    if (this.currentTrack && !this.currentTrack.isDefaultPlaylist) {
      this.queue.unshift(this.currentTrack);
    }
    this.queue.unshift(prev);

    this.playGeneration++;
    this.suppressNextIdle = true;
    this.audioPlayer.stop(true);
    this.killFfmpeg();
    await this.playNext();
    return prev;
  }

  stop(): void {
    this.playGeneration++;
    this.suppressNextIdle = true;
    this.defaultPlaylistSuppressed = true;
    this.pendingNextDefaultKey = null;
    this.audioPlayer.stop(true);
    this.killFfmpeg();
    this.currentResource = null;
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
    const wasPaused = this.status === 'paused';
    this.suppressNextIdle = true;
    this.audioPlayer.stop(true);
    this.killFfmpeg();
    await this.startStreamForCurrent(target);
    if (wasPaused) {
      this.pause();
    }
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
    this.currentResource?.volume?.setVolume(clamped / 100);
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

  onDefaultPlaylistChanged(): void {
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

  private killFfmpeg(): void {
    if (this.currentFfmpeg) {
      try {
        this.currentFfmpeg.kill('SIGKILL');
      } catch {
        // ignore
      }
      this.currentFfmpeg = null;
    }
  }

  private persistQueue(): void {
    // Do not persist default-playlist tracks as user currentTrack
    const persistedCurrent = this.currentTrack?.isDefaultPlaylist ? null : this.currentTrack;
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
