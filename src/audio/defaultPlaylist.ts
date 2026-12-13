import crypto from 'node:crypto';
import type { DefaultPlaylistMode, DefaultPlaylistTrack, Track } from '../types/music.js';

export const DEFAULT_PLAYLIST_REQUESTER_ID = 'default-playlist';
export const DEFAULT_PLAYLIST_REQUESTER_NAME = '預設播放清單';

export function defaultPlaylistTrackToTrack(item: DefaultPlaylistTrack): Track {
  return {
    id: crypto.randomUUID(),
    trackKey: item.trackKey,
    title: item.title,
    author: item.author,
    url: item.url,
    durationSec: item.durationSec,
    thumbnail: item.thumbnail,
    source: item.source,
    requesterId: DEFAULT_PLAYLIST_REQUESTER_ID,
    requesterName: DEFAULT_PLAYLIST_REQUESTER_NAME,
    addedAt: Date.now(),
    cacheState: item.cacheState ?? 'idle',
    cacheProgress: item.cacheProgress ?? 0,
    isDefaultPlaylist: true,
    defaultPlaylistId: item.playlistId,
  };
}

/**
 * Stateful selector for a guild's default playlist.
 * - `shuffle`: Fisher-Yates bag ensuring every track plays once per cycle,
 *   avoiding back-to-back repeats across cycle boundaries when length > 1.
 * - `sequential`: Loops through tracks in order, resilient to insertions/removals.
 */
export class DefaultPlaylistSelector {
  private shuffleBag: string[] = [];
  private seenIds = new Set<string>();
  private lastPlayedId: string | null = null;
  private sequentialFallbackIndex = 0;

  constructor(private readonly rng: () => number = Math.random) {}

  reset(): void {
    this.shuffleBag = [];
    this.seenIds.clear();
    this.lastPlayedId = null;
    this.sequentialFallbackIndex = 0;
  }

  peekNext(tracks: DefaultPlaylistTrack[], mode: DefaultPlaylistMode): DefaultPlaylistTrack | null {
    if (tracks.length === 0) return null;

    if (mode === 'sequential') {
      const idx = this.computeNextSequentialIndex(tracks);
      return tracks[idx] ?? null;
    }

    this.ensureShuffleBagReady(tracks);
    const nextId = this.shuffleBag[0];
    if (!nextId) return null;
    return tracks.find((t) => t.id === nextId) ?? null;
  }

  consumeNext(tracks: DefaultPlaylistTrack[], mode: DefaultPlaylistMode): DefaultPlaylistTrack | null {
    if (tracks.length === 0) return null;

    if (mode === 'sequential') {
      const idx = this.computeNextSequentialIndex(tracks);
      const chosen = tracks[idx];
      if (!chosen) return null;
      this.lastPlayedId = chosen.id;
      this.sequentialFallbackIndex = (idx + 1) % tracks.length;
      return chosen;
    }

    this.ensureShuffleBagReady(tracks);
    const nextId = this.shuffleBag.shift();
    if (!nextId) return null;
    const chosen = tracks.find((t) => t.id === nextId) ?? null;
    if (chosen) {
      this.lastPlayedId = chosen.id;
    }
    return chosen;
  }

  private computeNextSequentialIndex(tracks: DefaultPlaylistTrack[]): number {
    if (this.lastPlayedId) {
      const lastIdx = tracks.findIndex((t) => t.id === this.lastPlayedId);
      if (lastIdx >= 0) {
        return (lastIdx + 1) % tracks.length;
      }
    }
    return this.sequentialFallbackIndex % tracks.length;
  }

  private ensureShuffleBagReady(tracks: DefaultPlaylistTrack[]): void {
    const validIds = new Set(tracks.map((t) => t.id));

    // Remove deleted tracks from bag and seen set
    this.shuffleBag = this.shuffleBag.filter((id) => validIds.has(id));
    for (const id of [...this.seenIds]) {
      if (!validIds.has(id)) {
        this.seenIds.delete(id);
      }
    }

    // If a cycle is currently in progress, randomly insert newly added tracks into the remaining bag
    if (this.seenIds.size > 0) {
      for (const track of tracks) {
        if (!this.seenIds.has(track.id)) {
          this.seenIds.add(track.id);
          const insertAt = Math.floor(this.rng() * (this.shuffleBag.length + 1));
          this.shuffleBag.splice(insertAt, 0, track.id);
        }
      }
    }

    // Refill bag when empty
    if (this.shuffleBag.length === 0) {
      const ids = tracks.map((t) => t.id);
      for (let i = ids.length - 1; i > 0; i--) {
        const j = Math.floor(this.rng() * (i + 1));
        [ids[i], ids[j]] = [ids[j], ids[i]];
      }
      if (ids.length > 1 && this.lastPlayedId && ids[0] === this.lastPlayedId) {
        const lastIdx = ids.length - 1;
        [ids[0], ids[lastIdx]] = [ids[lastIdx], ids[0]];
      }
      this.shuffleBag = ids;
      this.seenIds = new Set(ids);
    }
  }
}
