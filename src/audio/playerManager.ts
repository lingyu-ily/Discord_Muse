import { EventEmitter } from 'node:events';
import type { AppDatabase } from '../db/repositories.js';
import type { GuildPlayerSnapshot } from '../types/music.js';
import type { BinaryManager } from './binaryManager.js';
import type { CacheManager, CacheProgressEvent } from './cacheManager.js';
import { GuildPlayer } from './guildPlayer.js';
import type { YtDlpService } from './ytdlp.js';

export class PlayerManager extends EventEmitter {
  private readonly players = new Map<string, GuildPlayer>();
  private progressInterval: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly db: AppDatabase,
    private readonly cache: CacheManager,
    private readonly ytdlp: YtDlpService,
    private readonly binaries: BinaryManager,
  ) {
    super();

    this.cache.setProtectedKeysProvider(() => this.getAllProtectedTrackKeys());

    this.cache.on('progress', (evt: CacheProgressEvent) => {
      for (const player of this.players.values()) {
        player.notifyCacheProgress(evt.trackKey);
      }
      this.emit('cacheProgress', evt);
    });

    // Periodic 1-second tick for playing guilds so web progress bar stays smooth
    this.progressInterval = setInterval(() => {
      for (const player of this.players.values()) {
        const snap = player.getSnapshot();
        if (snap.status === 'playing' || snap.emptyLeaveAt !== null) {
          this.emit('tick', snap);
        }
      }
    }, 1000);
    this.progressInterval.unref?.();
  }

  getOrCreate(guildId: string): GuildPlayer {
    let player = this.players.get(guildId);
    if (!player) {
      player = new GuildPlayer(guildId, this.db, this.cache, this.ytdlp, this.binaries);
      player.on('stateUpdate', (snap: GuildPlayerSnapshot) => {
        this.emit('stateUpdate', snap);
      });
      player.on('emptyPaused', (payload) => this.emit('emptyPaused', payload));
      player.on('emptyResumed', (payload) => this.emit('emptyResumed', payload));
      player.on('emptyLeaveTimeout', (payload) => this.emit('emptyLeaveTimeout', payload));
      player.on('voiceChannelLeft', (payload) => this.emit('voiceChannelLeft', payload));
      player.on('trackError', (payload) => this.emit('trackError', payload));
      player.on('defaultPlaylistErrorLimit', (payload) =>
        this.emit('defaultPlaylistErrorLimit', payload),
      );
      this.players.set(guildId, player);
    }
    return player;
  }

  get(guildId: string): GuildPlayer | undefined {
    return this.players.get(guildId);
  }

  listSnapshots(): GuildPlayerSnapshot[] {
    return [...this.players.values()].map((p) => p.getSnapshot());
  }

  getAllProtectedTrackKeys(): Set<string> {
    const keys = new Set<string>();
    for (const player of this.players.values()) {
      for (const key of player.getProtectedTrackKeys()) {
        keys.add(key);
      }
    }
    return keys;
  }

  shutdownAll(): void {
    if (this.progressInterval) {
      clearInterval(this.progressInterval);
      this.progressInterval = null;
    }
    for (const player of this.players.values()) {
      player.dispose();
    }
    this.players.clear();
  }
}
