import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openSqliteDatabase } from './database.js';
import { isFluxerGuildId } from '../platform/guildKey.js';
import type {
  ActionLogEntry,
  ActionReplyMode,
  ActionSource,
  CacheBucket,
  CacheEntry,
  DefaultPlaylistMode,
  DefaultPlaylistSummary,
  DefaultPlaylistTrack,
  GlobalSettings,
  GuildSettings,
  LoopMode,
  LoudnessInfo,
  PlaybackSourceMode,
  RpcActivityType,
  Track,
  TrackFadeMode,
} from '../types/music.js';

export interface NewDefaultPlaylistTrackInput {
  trackKey: string;
  title: string;
  author: string;
  url: string;
  durationSec: number;
  thumbnail: string | null;
  source: string;
  addedById: string;
  addedByName: string;
  addedAt?: number;
}

export interface DatabaseDefaults {
  cacheMaxSizeMb?: number;
  precacheConcurrency?: number;
  emptyChannelTimeoutSec?: number;
  ytdlpCookiesPath?: string;
  webPublicUrl?: string;
  spotifyCacheEnabled?: boolean;
  spotifyCacheMaxSizeMb?: number;
}

export class AppDatabase {
  private readonly db: DatabaseSync;
  private readonly defaults: Required<DatabaseDefaults>;

  constructor(dbPath: string, defaults: DatabaseDefaults = {}) {
    this.db = openSqliteDatabase(dbPath);
    this.defaults = {
      cacheMaxSizeMb: defaults.cacheMaxSizeMb ?? 2048,
      precacheConcurrency: defaults.precacheConcurrency ?? 2,
      emptyChannelTimeoutSec: defaults.emptyChannelTimeoutSec ?? 180,
      ytdlpCookiesPath: defaults.ytdlpCookiesPath ?? '',
      webPublicUrl: (defaults.webPublicUrl ?? '').trim().replace(/\/+$/, ''),
      spotifyCacheEnabled: defaults.spotifyCacheEnabled ?? true,
      spotifyCacheMaxSizeMb: defaults.spotifyCacheMaxSizeMb ?? 1024,
    };

    // Seed global_settings row once using env/egg defaults on fresh database
    this.db
      .prepare(
        `INSERT OR IGNORE INTO global_settings (
          id, cache_max_size_mb, precache_concurrency, ytdlp_cookies_path, web_public_url,
          spotify_cache_enabled, spotify_cache_max_size_mb
        ) VALUES (1, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.defaults.cacheMaxSizeMb,
        this.defaults.precacheConcurrency,
        this.defaults.ytdlpCookiesPath,
        this.defaults.webPublicUrl,
        this.defaults.spotifyCacheEnabled ? 1 : 0,
        this.defaults.spotifyCacheMaxSizeMb,
      );
  }

  close(): void {
    this.db.close();
  }

  // ==================== Global Settings ====================

  getGlobalSettings(): GlobalSettings {
    const row = this.db
      .prepare('SELECT * FROM global_settings WHERE id = 1')
      .get() as Record<string, unknown>;

    return {
      rpcPresenceEnabled: Boolean(row.rpc_presence_enabled),
      rpcActivityType: (row.rpc_activity_type as RpcActivityType) || 'Listening',
      rpcTemplate: String(row.rpc_template ?? '{title} - {author}'),
      rpcIdleText: String(row.rpc_idle_text ?? '/play 點歌 | Discord Muse'),
      cacheEnabled: Boolean(row.cache_enabled),
      cacheMaxSizeMb: Number(row.cache_max_size_mb ?? this.defaults.cacheMaxSizeMb),
      precacheConcurrency: Number(row.precache_concurrency ?? this.defaults.precacheConcurrency),
      ytdlpCookiesPath: String(row.ytdlp_cookies_path ?? ''),
      webPublicUrl: String(row.web_public_url ?? ''),
      spotifyCacheEnabled:
        row.spotify_cache_enabled === undefined
          ? this.defaults.spotifyCacheEnabled
          : Boolean(row.spotify_cache_enabled),
      spotifyCacheMaxSizeMb: Number(
        row.spotify_cache_max_size_mb ?? this.defaults.spotifyCacheMaxSizeMb,
      ),
    };
  }

  updateGlobalSettings(patch: Partial<GlobalSettings>): GlobalSettings {
    const cur = this.getGlobalSettings();
    const next: GlobalSettings = { ...cur, ...patch };
    const normalizedPublicUrl = next.webPublicUrl.trim().replace(/\/+$/, '');
    this.db
      .prepare(
        `UPDATE global_settings SET
          rpc_presence_enabled = ?,
          rpc_activity_type = ?,
          rpc_template = ?,
          rpc_idle_text = ?,
          cache_enabled = ?,
          cache_max_size_mb = ?,
          precache_concurrency = ?,
          ytdlp_cookies_path = ?,
          web_public_url = ?,
          spotify_cache_enabled = ?,
          spotify_cache_max_size_mb = ?
        WHERE id = 1`,
      )
      .run(
        next.rpcPresenceEnabled ? 1 : 0,
        next.rpcActivityType,
        next.rpcTemplate,
        next.rpcIdleText,
        next.cacheEnabled ? 1 : 0,
        Math.max(64, Math.min(102400, Math.round(next.cacheMaxSizeMb))),
        Math.max(1, Math.min(8, Math.round(next.precacheConcurrency))),
        next.ytdlpCookiesPath,
        normalizedPublicUrl,
        next.spotifyCacheEnabled ? 1 : 0,
        Math.max(64, Math.min(102400, Math.round(next.spotifyCacheMaxSizeMb))),
      );
    return this.getGlobalSettings();
  }

  // ==================== Guild Settings ====================

  getGuildSettings(guildId: string): GuildSettings {
    let row = this.db
      .prepare('SELECT * FROM guild_settings WHERE guild_id = ?')
      .get(guildId) as Record<string, unknown> | undefined;

    if (!row) {
      const defaultLogSources = isFluxerGuildId(guildId)
        ? '["fluxer","web","system"]'
        : '["discord","web","system"]';
      this.db
        .prepare(
          `INSERT INTO guild_settings (guild_id, empty_channel_timeout_sec, log_sources_json) VALUES (?, ?, ?)`,
        )
        .run(guildId, this.defaults.emptyChannelTimeoutSec, defaultLogSources);
      row = this.db
        .prepare('SELECT * FROM guild_settings WHERE guild_id = ?')
        .get(guildId) as Record<string, unknown>;
    }

    let logSources: ActionSource[] = isFluxerGuildId(guildId)
      ? ['fluxer', 'web', 'system']
      : ['discord', 'web', 'system'];
    try {
      const parsed = JSON.parse(String(row.log_sources_json ?? '[]'));
      if (Array.isArray(parsed)) {
        logSources = parsed.filter(
          (s): s is ActionSource =>
            s === 'discord' || s === 'fluxer' || s === 'web' || s === 'system',
        );
      }
    } catch {
      // keep default
    }

    return {
      guildId: String(row.guild_id),
      controlChannelId: row.control_channel_id ? String(row.control_channel_id) : null,
      controlMessageId: row.control_message_id ? String(row.control_message_id) : null,
      controlChannelDirectRequest: Boolean(row.control_channel_direct_request),
      controlPanelRemoveReactions:
        row.control_panel_remove_reactions === undefined
          ? true
          : Boolean(row.control_panel_remove_reactions),
      actionReplyMode: (row.action_reply_mode as ActionReplyMode) || 'ephemeral',
      actionReplyDeleteSec: Number(row.action_reply_delete_sec ?? 10),
      ephemeralAutoDeleteEnabled: Boolean(row.ephemeral_auto_delete_enabled),
      ephemeralDeleteSec: Number(row.ephemeral_delete_sec ?? 10),
      logChannelId: row.log_channel_id ? String(row.log_channel_id) : null,
      logEnabled: Boolean(row.log_enabled),
      logSources,
      emptyChannelTimeoutSec: Number(row.empty_channel_timeout_sec ?? this.defaults.emptyChannelTimeoutSec),
      autoResumeOnRejoin: Boolean(row.auto_resume_on_rejoin),
      voiceStatusEnabled: Boolean(row.voice_status_enabled),
      voiceStatusTemplate: String(row.voice_status_template ?? '🎵 {title}'),
      defaultVolume: Number(row.default_volume ?? 100),
      normalizeVolume: Boolean(row.normalize_volume),
      normalizeTargetLufs: Number(row.normalize_target_lufs ?? -14),
      maxQueueSize: Number(row.max_queue_size ?? 500),
      djRoleId: row.dj_role_id ? String(row.dj_role_id) : null,
      webAccessRoleId: row.web_access_role_id ? String(row.web_access_role_id) : null,
      webAccessTtlMin: Number(row.web_access_ttl_min ?? 30),
      requireSameVoiceChannel:
        row.require_same_voice_channel === undefined
          ? false
          : Boolean(row.require_same_voice_channel),
      defaultPlaylistEnabled:
        row.default_playlist_enabled === undefined
          ? true
          : Boolean(row.default_playlist_enabled),
      defaultPlaylistMode:
        row.default_playlist_mode === 'sequential' ? 'sequential' : 'shuffle',
      defaultPlaylistInterruptOnRequest:
        row.default_playlist_interrupt === undefined
          ? true
          : Boolean(row.default_playlist_interrupt),
      pauseFadeEnabled:
        row.pause_fade_enabled === undefined ? true : Boolean(row.pause_fade_enabled),
      pauseFadeSec: Number(row.pause_fade_sec ?? 0.8),
      trackFadeEnabled:
        row.track_fade_enabled === undefined ? false : Boolean(row.track_fade_enabled),
      trackFadeMode: row.track_fade_mode === 'crossfade' ? 'crossfade' : 'sequential',
      trackFadeSec: Number(row.track_fade_sec ?? 3.0),
      playbackSourceMode:
        row.playback_source_mode === 'spotify' || row.playback_source_mode === 'dual'
          ? (row.playback_source_mode as PlaybackSourceMode)
          : 'youtube',
    };
  }

  updateGuildSettings(guildId: string, patch: Partial<Omit<GuildSettings, 'guildId'>>): GuildSettings {
    const cur = this.getGuildSettings(guildId);
    const next: GuildSettings = { ...cur, ...patch, guildId };
    const safeDefaultMode: DefaultPlaylistMode =
      next.defaultPlaylistMode === 'sequential' ? 'sequential' : 'shuffle';
    const safeTrackFadeMode: TrackFadeMode =
      next.trackFadeMode === 'crossfade' ? 'crossfade' : 'sequential';
    const safePlaybackSourceMode: PlaybackSourceMode =
      next.playbackSourceMode === 'spotify' || next.playbackSourceMode === 'dual'
        ? next.playbackSourceMode
        : 'youtube';
    const clampTenths = (value: number, min: number, max: number, fallback: number): number => {
      if (!Number.isFinite(value)) return fallback;
      const clamped = Math.max(min, Math.min(max, value));
      return Math.round(clamped * 10) / 10;
    };
    this.db
      .prepare(
        `UPDATE guild_settings SET
          control_channel_id = ?,
          control_message_id = ?,
          control_channel_direct_request = ?,
          control_panel_remove_reactions = ?,
          action_reply_mode = ?,
          action_reply_delete_sec = ?,
          ephemeral_auto_delete_enabled = ?,
          ephemeral_delete_sec = ?,
          log_channel_id = ?,
          log_enabled = ?,
          log_sources_json = ?,
          empty_channel_timeout_sec = ?,
          auto_resume_on_rejoin = ?,
          voice_status_enabled = ?,
          voice_status_template = ?,
          default_volume = ?,
          normalize_volume = ?,
          normalize_target_lufs = ?,
          max_queue_size = ?,
          dj_role_id = ?,
          web_access_role_id = ?,
          web_access_ttl_min = ?,
          require_same_voice_channel = ?,
          default_playlist_enabled = ?,
          default_playlist_mode = ?,
          default_playlist_interrupt = ?,
          pause_fade_enabled = ?,
          pause_fade_sec = ?,
          track_fade_enabled = ?,
          track_fade_mode = ?,
          track_fade_sec = ?,
          playback_source_mode = ?
        WHERE guild_id = ?`,
      )
      .run(
        next.controlChannelId,
        next.controlMessageId,
        next.controlChannelDirectRequest ? 1 : 0,
        next.controlPanelRemoveReactions ? 1 : 0,
        next.actionReplyMode,
        Math.max(2, Math.min(300, Math.round(next.actionReplyDeleteSec))),
        next.ephemeralAutoDeleteEnabled ? 1 : 0,
        Math.max(2, Math.min(300, Math.round(next.ephemeralDeleteSec))),
        next.logChannelId,
        next.logEnabled ? 1 : 0,
        JSON.stringify(next.logSources),
        Math.max(0, Math.min(86400, Math.round(next.emptyChannelTimeoutSec))),
        next.autoResumeOnRejoin ? 1 : 0,
        next.voiceStatusEnabled ? 1 : 0,
        next.voiceStatusTemplate,
        Math.max(0, Math.min(150, Math.round(next.defaultVolume))),
        next.normalizeVolume ? 1 : 0,
        Math.max(-24, Math.min(-5, Number(next.normalizeTargetLufs))),
        Math.max(10, Math.min(2000, Math.round(next.maxQueueSize))),
        next.djRoleId,
        next.webAccessRoleId,
        Math.max(5, Math.min(1440, Math.round(Number(next.webAccessTtlMin) || 30))),
        next.requireSameVoiceChannel ? 1 : 0,
        next.defaultPlaylistEnabled ? 1 : 0,
        safeDefaultMode,
        next.defaultPlaylistInterruptOnRequest ? 1 : 0,
        next.pauseFadeEnabled ? 1 : 0,
        clampTenths(Number(next.pauseFadeSec), 0.1, 5.0, 0.8),
        next.trackFadeEnabled ? 1 : 0,
        safeTrackFadeMode,
        clampTenths(Number(next.trackFadeSec), 0.5, 15.0, 3.0),
        safePlaybackSourceMode,
        guildId,
      );
    return this.getGuildSettings(guildId);
  }

  // ==================== Cache Entries ====================

  private mapCacheRow(row: Record<string, unknown>): CacheEntry {
    let loudness: LoudnessInfo | null = null;
    if (row.loudness_json) {
      try {
        loudness = JSON.parse(String(row.loudness_json)) as LoudnessInfo;
      } catch {
        loudness = null;
      }
    }
    return {
      trackKey: String(row.track_key),
      cacheBucket:
        row.cache_bucket === 'spotify' || String(row.track_key).startsWith('sp_')
          ? 'spotify'
          : 'youtube',
      sourceUrl: String(row.source_url),
      title: String(row.title),
      author: String(row.author),
      durationSec: Number(row.duration_sec ?? 0),
      thumbnail: row.thumbnail ? String(row.thumbnail) : null,
      filePath: String(row.file_path),
      fileSizeBytes: Number(row.file_size_bytes ?? 0),
      loudness,
      lastAccessedAt: Number(row.last_accessed_at),
      createdAt: Number(row.created_at),
    };
  }

  getCacheEntry(trackKey: string): CacheEntry | null {
    const row = this.db
      .prepare('SELECT * FROM cache_entries WHERE track_key = ?')
      .get(trackKey) as Record<string, unknown> | undefined;
    return row ? this.mapCacheRow(row) : null;
  }

  listCacheEntries(orderBy: 'lru' | 'recent' = 'recent', bucket?: CacheBucket): CacheEntry[] {
    const dir = orderBy === 'lru' ? 'ASC' : 'DESC';
    if (bucket) {
      const rows = this.db
        .prepare(`SELECT * FROM cache_entries WHERE cache_bucket = ? ORDER BY last_accessed_at ${dir}`)
        .all(bucket) as Record<string, unknown>[];
      return rows.map((r) => this.mapCacheRow(r));
    }
    const rows = this.db
      .prepare(`SELECT * FROM cache_entries ORDER BY last_accessed_at ${dir}`)
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapCacheRow(r));
  }

  upsertCacheEntry(entry: CacheEntry): void {
    const bucket: CacheBucket =
      entry.cacheBucket ?? (entry.trackKey.startsWith('sp_') ? 'spotify' : 'youtube');
    this.db
      .prepare(
        `INSERT INTO cache_entries (
          track_key, cache_bucket, source_url, title, author, duration_sec, thumbnail,
          file_path, file_size_bytes, loudness_json, last_accessed_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(track_key) DO UPDATE SET
          cache_bucket = excluded.cache_bucket,
          source_url = excluded.source_url,
          title = excluded.title,
          author = excluded.author,
          duration_sec = excluded.duration_sec,
          thumbnail = excluded.thumbnail,
          file_path = excluded.file_path,
          file_size_bytes = excluded.file_size_bytes,
          loudness_json = COALESCE(excluded.loudness_json, cache_entries.loudness_json),
          last_accessed_at = excluded.last_accessed_at`,
      )
      .run(
        entry.trackKey,
        bucket,
        entry.sourceUrl,
        entry.title,
        entry.author,
        entry.durationSec,
        entry.thumbnail,
        entry.filePath,
        entry.fileSizeBytes,
        entry.loudness ? JSON.stringify(entry.loudness) : null,
        entry.lastAccessedAt,
        entry.createdAt,
      );
  }

  updateCacheLoudness(trackKey: string, loudness: LoudnessInfo): void {
    this.db
      .prepare('UPDATE cache_entries SET loudness_json = ? WHERE track_key = ?')
      .run(JSON.stringify(loudness), trackKey);
  }

  touchCacheEntry(trackKey: string, now = Date.now()): void {
    this.db
      .prepare('UPDATE cache_entries SET last_accessed_at = ? WHERE track_key = ?')
      .run(now, trackKey);
  }

  deleteCacheEntry(trackKey: string): void {
    this.db.prepare('DELETE FROM cache_entries WHERE track_key = ?').run(trackKey);
  }

  getTotalCacheBytes(bucket?: CacheBucket): number {
    const row = (
      bucket
        ? this.db
            .prepare('SELECT COALESCE(SUM(file_size_bytes), 0) AS total FROM cache_entries WHERE cache_bucket = ?')
            .get(bucket)
        : this.db
            .prepare('SELECT COALESCE(SUM(file_size_bytes), 0) AS total FROM cache_entries')
            .get()
    ) as Record<string, unknown>;
    return Number(row.total ?? 0);
  }

  // ==================== Separate Spotify Cache Metadata ====================

  upsertSpotifyCacheMeta(meta: {
    relativePath: string;
    trackKey: string | null;
    title: string | null;
    author: string | null;
    durationSec: number;
    url: string | null;
    updatedAt?: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO spotify_cache_metadata (
          relative_path, track_key, title, author, duration_sec, url, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(relative_path) DO UPDATE SET
          track_key = COALESCE(excluded.track_key, spotify_cache_metadata.track_key),
          title = COALESCE(excluded.title, spotify_cache_metadata.title),
          author = COALESCE(excluded.author, spotify_cache_metadata.author),
          duration_sec = CASE WHEN excluded.duration_sec > 0 THEN excluded.duration_sec ELSE spotify_cache_metadata.duration_sec END,
          url = COALESCE(excluded.url, spotify_cache_metadata.url),
          updated_at = excluded.updated_at`,
      )
      .run(
        meta.relativePath,
        meta.trackKey,
        meta.title,
        meta.author,
        Math.max(0, Math.floor(meta.durationSec)),
        meta.url,
        meta.updatedAt ?? Date.now(),
      );
  }

  listSpotifyCacheMeta(): Map<
    string,
    { trackKey: string | null; title: string | null; author: string | null; durationSec: number; url: string | null }
  > {
    const rows = this.db
      .prepare('SELECT * FROM spotify_cache_metadata')
      .all() as Record<string, unknown>[];
    const map = new Map<
      string,
      { trackKey: string | null; title: string | null; author: string | null; durationSec: number; url: string | null }
    >();
    for (const r of rows) {
      map.set(String(r.relative_path), {
        trackKey: r.track_key ? String(r.track_key) : null,
        title: r.title ? String(r.title) : null,
        author: r.author ? String(r.author) : null,
        durationSec: Number(r.duration_sec ?? 0),
        url: r.url ? String(r.url) : null,
      });
    }
    return map;
  }

  deleteSpotifyCacheMeta(relativePath: string): void {
    this.db
      .prepare('DELETE FROM spotify_cache_metadata WHERE relative_path = ?')
      .run(relativePath);
  }

  clearSpotifyCacheMeta(): void {
    this.db.prepare('DELETE FROM spotify_cache_metadata').run();
  }

  // ==================== Action Logs ====================

  insertActionLog(entry: Omit<ActionLogEntry, 'id'>): ActionLogEntry {
    const res = this.db
      .prepare(
        `INSERT INTO action_logs (guild_id, actor_id, actor_name, source, action, details, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.guildId,
        entry.actorId,
        entry.actorName,
        entry.source,
        entry.action,
        entry.details,
        entry.createdAt,
      );

    // Retain most recent 2000 logs per guild to keep DB compact
    this.db
      .prepare(
        `DELETE FROM action_logs WHERE guild_id = ? AND id NOT IN (
          SELECT id FROM action_logs WHERE guild_id = ? ORDER BY id DESC LIMIT 2000
        )`,
      )
      .run(entry.guildId, entry.guildId);

    return {
      id: Number(res.lastInsertRowid),
      ...entry,
    };
  }

  listActionLogs(
    guildId: string,
    options: { limit?: number; offset?: number; source?: ActionSource | 'all'; search?: string } = {},
  ): ActionLogEntry[] {
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    const offset = Math.max(0, options.offset ?? 0);
    const clauses = ['guild_id = ?'];
    const params: (string | number)[] = [guildId];

    if (options.source && options.source !== 'all') {
      clauses.push('source = ?');
      params.push(options.source);
    }
    if (options.search && options.search.trim().length > 0) {
      clauses.push('(actor_name LIKE ? OR action LIKE ? OR details LIKE ?)');
      const q = `%${options.search.trim()}%`;
      params.push(q, q, q);
    }

    params.push(limit, offset);
    const rows = this.db
      .prepare(
        `SELECT * FROM action_logs WHERE ${clauses.join(' AND ')} ORDER BY id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params) as Record<string, unknown>[];

    return rows.map((r) => ({
      id: Number(r.id),
      guildId: String(r.guild_id),
      actorId: String(r.actor_id),
      actorName: String(r.actor_name),
      source: r.source as ActionSource,
      action: String(r.action),
      details: String(r.details),
      createdAt: Number(r.created_at),
    }));
  }

  // ==================== Persisted Guild Queue ====================

  saveGuildQueue(
    guildId: string,
    currentTrack: Track | null,
    queue: Track[],
    loopMode: LoopMode,
    volume: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO guild_queues (guild_id, current_track_json, queue_json, loop_mode, volume, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(guild_id) DO UPDATE SET
           current_track_json = excluded.current_track_json,
           queue_json = excluded.queue_json,
           loop_mode = excluded.loop_mode,
           volume = excluded.volume,
           updated_at = excluded.updated_at`,
      )
      .run(
        guildId,
        currentTrack ? JSON.stringify(currentTrack) : null,
        JSON.stringify(queue),
        loopMode,
        volume,
        Date.now(),
      );
  }

  loadGuildQueue(guildId: string): {
    currentTrack: Track | null;
    queue: Track[];
    loopMode: LoopMode;
    volume: number;
  } | null {
    const row = this.db
      .prepare('SELECT * FROM guild_queues WHERE guild_id = ?')
      .get(guildId) as Record<string, unknown> | undefined;
    if (!row) return null;

    try {
      const currentTrack = row.current_track_json
        ? (JSON.parse(String(row.current_track_json)) as Track)
        : null;
      const queue = JSON.parse(String(row.queue_json ?? '[]')) as Track[];
      return {
        currentTrack,
        queue: Array.isArray(queue) ? queue : [],
        loopMode: (row.loop_mode as LoopMode) || 'off',
        volume: Number(row.volume ?? 100),
      };
    } catch {
      return null;
    }
  }

  // ==================== Default Playlist Tracks ====================

  activeDefaultPlaylistId(guildId: string): string {
    const query = this.db.prepare('SELECT active_default_playlist_id AS id FROM guild_settings WHERE guild_id = ?');
    let row = query.get(guildId);
    if (!row) {
      this.getGuildSettings(guildId);
      row = query.get(guildId);
    }
    if (!row?.id) throw new Error('找不到使用中的預設歌單。');
    return String(row.id);
  }

  listDefaultPlaylists(guildId: string): DefaultPlaylistSummary[] {
    this.activeDefaultPlaylistId(guildId);
    return this.db.prepare(`
      SELECT p.id, p.name, COUNT(t.id) AS trackCount FROM guild_default_playlists p
      LEFT JOIN guild_default_playlist_tracks t ON t.guild_id = p.guild_id AND t.playlist_id = p.id
      WHERE p.guild_id = ? GROUP BY p.rowid ORDER BY p.rowid
    `).all(guildId) as unknown as DefaultPlaylistSummary[];
  }

  getDefaultPlaylist(guildId: string, id = this.activeDefaultPlaylistId(guildId)): DefaultPlaylistSummary {
    const row = this.db.prepare(`
      SELECT p.id, p.name, (SELECT COUNT(*) FROM guild_default_playlist_tracks
        WHERE guild_id = p.guild_id AND playlist_id = p.id) AS trackCount
      FROM guild_default_playlists p WHERE p.guild_id = ? AND p.id = ?
    `).get(guildId, id);
    if (!row) throw new Error('找不到此預設歌單，請重新整理。');
    return { id: String(row.id), name: String(row.name), trackCount: Number(row.trackCount) };
  }

  private validatePlaylistName(guildId: string, name: string, id = ''): string {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 80 || /[\r\n]/.test(trimmed)) {
      throw new Error('歌單名稱須為 1 至 80 個字元，且不能換行。');
    }
    if (this.db.prepare('SELECT 1 FROM guild_default_playlists WHERE guild_id = ? AND name = ? AND id <> ?')
      .get(guildId, trimmed, id)) throw new Error('已有同名的預設歌單。');
    return trimmed;
  }

  createDefaultPlaylist(guildId: string, name: string): DefaultPlaylistSummary {
    this.activeDefaultPlaylistId(guildId);
    const id = crypto.randomUUID();
    this.db.prepare('INSERT INTO guild_default_playlists (id, guild_id, name) VALUES (?, ?, ?)')
      .run(id, guildId, this.validatePlaylistName(guildId, name));
    return this.getDefaultPlaylist(guildId, id);
  }

  renameDefaultPlaylist(guildId: string, id: string, name: string): DefaultPlaylistSummary {
    this.db.prepare('UPDATE guild_default_playlists SET name = ? WHERE guild_id = ? AND id = ?')
      .run(this.validatePlaylistName(guildId, name, id), guildId, id);
    return this.getDefaultPlaylist(guildId, id);
  }

  deleteDefaultPlaylist(guildId: string, id: string): void {
    if (id === this.activeDefaultPlaylistId(guildId)) throw new Error('請先切換至其他歌單，再刪除這份歌單。');
    const result = this.db.prepare('DELETE FROM guild_default_playlists WHERE guild_id = ? AND id = ?')
      .run(guildId, id);
    if (!result.changes) throw new Error('找不到此預設歌單，請重新整理。');
  }

  setActiveDefaultPlaylist(guildId: string, id: string): boolean {
    this.getDefaultPlaylist(guildId, id);
    const result = this.db.prepare(`
      UPDATE guild_settings SET active_default_playlist_id = ?
      WHERE guild_id = ? AND active_default_playlist_id <> ?
    `).run(id, guildId, id);
    return Boolean(result.changes);
  }

  private mapDefaultPlaylistRow(row: Record<string, unknown>): DefaultPlaylistTrack {
    return {
      id: String(row.id),
      guildId: String(row.guild_id),
      playlistId: String(row.playlist_id),
      position: Number(row.position ?? 0),
      trackKey: String(row.track_key),
      title: String(row.title),
      author: String(row.author),
      url: String(row.url),
      durationSec: Number(row.duration_sec ?? 0),
      thumbnail: row.thumbnail ? String(row.thumbnail) : null,
      source: String(row.source ?? 'youtube'),
      addedById: String(row.added_by_id ?? 'system'),
      addedByName: String(row.added_by_name ?? 'System'),
      addedAt: Number(row.added_at ?? Date.now()),
    };
  }

  private reindexDefaultPlaylistPositions(guildId: string, playlistId: string): void {
    const rows = this.db
      .prepare('SELECT id FROM guild_default_playlist_tracks WHERE guild_id = ? AND playlist_id = ? ORDER BY position ASC, added_at ASC')
      .all(guildId, playlistId) as Array<{ id: string }>;
    const updateStmt = this.db.prepare(
      'UPDATE guild_default_playlist_tracks SET position = ? WHERE id = ? AND guild_id = ?',
    );
    rows.forEach((r, idx) => {
      updateStmt.run(idx, r.id, guildId);
    });
  }

  listDefaultPlaylistTracks(guildId: string, playlistId = this.activeDefaultPlaylistId(guildId)): DefaultPlaylistTrack[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM guild_default_playlist_tracks WHERE guild_id = ? AND playlist_id = ? ORDER BY position ASC, added_at ASC',
      )
      .all(guildId, playlistId) as Record<string, unknown>[];
    return rows.map((r) => this.mapDefaultPlaylistRow(r));
  }

  countDefaultPlaylistTracks(guildId: string, playlistId?: string): number {
    return this.getDefaultPlaylist(guildId, playlistId).trackCount;
  }

  addDefaultPlaylistTracks(
    guildId: string,
    items: NewDefaultPlaylistTrackInput[],
    playlistId = this.activeDefaultPlaylistId(guildId),
  ): {
    added: DefaultPlaylistTrack[];
    skippedDuplicates: number;
    rejectedLimit: number;
  } {
    this.getDefaultPlaylist(guildId, playlistId);
    const existing = this.listDefaultPlaylistTracks(guildId, playlistId);
    const existingKeys = new Set(existing.map((t) => t.trackKey));
    let nextPos = existing.length;
    const added: DefaultPlaylistTrack[] = [];
    let skippedDuplicates = 0;
    let rejectedLimit = 0;

    const insertStmt = this.db.prepare(
      `INSERT INTO guild_default_playlist_tracks (
        id, guild_id, playlist_id, position, track_key, title, author, url,
        duration_sec, thumbnail, source, added_by_id, added_by_name, added_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    this.db.exec('BEGIN');
    try {
      for (const item of items) {
        if (existingKeys.has(item.trackKey)) {
          skippedDuplicates++;
          continue;
        }
        if (nextPos >= 500) {
          rejectedLimit++;
          continue;
        }
        const id = crypto.randomUUID();
        const addedAt = item.addedAt ?? Date.now();
        insertStmt.run(
          id,
          guildId,
          playlistId,
          nextPos,
          item.trackKey,
          item.title,
          item.author,
          item.url,
          Math.max(0, Math.floor(item.durationSec)),
          item.thumbnail,
          item.source || 'youtube',
          item.addedById,
          item.addedByName,
          addedAt,
        );
        existingKeys.add(item.trackKey);
        added.push({
          id,
          guildId,
          playlistId,
          position: nextPos,
          trackKey: item.trackKey,
          title: item.title,
          author: item.author,
          url: item.url,
          durationSec: Math.max(0, Math.floor(item.durationSec)),
          thumbnail: item.thumbnail,
          source: item.source || 'youtube',
          addedById: item.addedById,
          addedByName: item.addedByName,
          addedAt,
        });
        nextPos++;
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return { added, skippedDuplicates, rejectedLimit };
  }

  removeDefaultPlaylistTracks(guildId: string, ids: string[], playlistId = this.activeDefaultPlaylistId(guildId)): DefaultPlaylistTrack[] {
    if (ids.length === 0) return [];
    const existing = this.listDefaultPlaylistTracks(guildId, playlistId);
    const idSet = new Set(ids);
    const removed = existing.filter((t) => idSet.has(t.id));
    if (removed.length === 0) return [];

    const delStmt = this.db.prepare(
      'DELETE FROM guild_default_playlist_tracks WHERE guild_id = ? AND id = ?',
    );
    this.db.exec('BEGIN');
    try {
      for (const item of removed) {
        delStmt.run(guildId, item.id);
      }
      this.reindexDefaultPlaylistPositions(guildId, playlistId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return removed;
  }

  removeDefaultPlaylistTrackByIndex(guildId: string, index: number): DefaultPlaylistTrack | null {
    if (!Number.isInteger(index) || index < 0) return null;
    const list = this.listDefaultPlaylistTracks(guildId);
    const target = list[index];
    if (!target) return null;
    const removed = this.removeDefaultPlaylistTracks(guildId, [target.id]);
    return removed[0] ?? null;
  }

  moveDefaultPlaylistTrack(guildId: string, fromIndex: number, toIndex: number, playlistId?: string): boolean {
    const list = this.listDefaultPlaylistTracks(guildId, playlistId);
    if (
      !Number.isInteger(fromIndex) ||
      !Number.isInteger(toIndex) ||
      fromIndex < 0 ||
      fromIndex >= list.length ||
      toIndex < 0 ||
      toIndex >= list.length ||
      fromIndex === toIndex
    ) {
      return false;
    }

    const reordered = [...list];
    const [moved] = reordered.splice(fromIndex, 1);
    reordered.splice(toIndex, 0, moved);

    const updateStmt = this.db.prepare(
      'UPDATE guild_default_playlist_tracks SET position = ? WHERE id = ? AND guild_id = ?',
    );
    this.db.exec('BEGIN');
    try {
      reordered.forEach((item, idx) => {
        updateStmt.run(idx, item.id, guildId);
      });
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return true;
  }

  clearDefaultPlaylist(guildId: string, playlistId = this.activeDefaultPlaylistId(guildId)): number {
    return Number(this.db.prepare('DELETE FROM guild_default_playlist_tracks WHERE guild_id = ? AND playlist_id = ?')
      .run(guildId, playlistId).changes);
  }
}
