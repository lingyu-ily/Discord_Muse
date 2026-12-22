import { DatabaseSync } from 'node:sqlite';

export function openSqliteDatabase(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS global_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      rpc_presence_enabled INTEGER NOT NULL DEFAULT 1,
      rpc_activity_type TEXT NOT NULL DEFAULT 'Listening',
      rpc_template TEXT NOT NULL DEFAULT '{title} - {author}',
      rpc_idle_text TEXT NOT NULL DEFAULT '/play 點歌 | Discord Muse',
      cache_enabled INTEGER NOT NULL DEFAULT 1,
      cache_max_size_mb INTEGER NOT NULL DEFAULT 2048,
      precache_concurrency INTEGER NOT NULL DEFAULT 2,
      ytdlp_cookies_path TEXT NOT NULL DEFAULT '',
      web_public_url TEXT NOT NULL DEFAULT '',
      spotify_cache_enabled INTEGER NOT NULL DEFAULT 1,
      spotify_cache_max_size_mb INTEGER NOT NULL DEFAULT 1024
    );

    CREATE TABLE IF NOT EXISTS guild_settings (
      guild_id TEXT PRIMARY KEY,
      control_channel_id TEXT,
      control_message_id TEXT,
      control_channel_direct_request INTEGER NOT NULL DEFAULT 1,
      control_panel_remove_reactions INTEGER NOT NULL DEFAULT 1,
      action_reply_mode TEXT NOT NULL DEFAULT 'ephemeral',
      action_reply_delete_sec INTEGER NOT NULL DEFAULT 10,
      ephemeral_auto_delete_enabled INTEGER NOT NULL DEFAULT 0,
      ephemeral_delete_sec INTEGER NOT NULL DEFAULT 10,
      log_channel_id TEXT,
      log_enabled INTEGER NOT NULL DEFAULT 0,
      log_sources_json TEXT NOT NULL DEFAULT '["discord","web","system"]',
      empty_channel_timeout_sec INTEGER NOT NULL DEFAULT 180,
      auto_resume_on_rejoin INTEGER NOT NULL DEFAULT 1,
      voice_status_enabled INTEGER NOT NULL DEFAULT 1,
      voice_status_template TEXT NOT NULL DEFAULT '🎵 {title}',
      default_volume INTEGER NOT NULL DEFAULT 100,
      normalize_volume INTEGER NOT NULL DEFAULT 1,
      normalize_target_lufs REAL NOT NULL DEFAULT -14,
      max_queue_size INTEGER NOT NULL DEFAULT 500,
      dj_role_id TEXT,
      web_access_role_id TEXT,
      web_access_ttl_min INTEGER NOT NULL DEFAULT 30,
      require_same_voice_channel INTEGER NOT NULL DEFAULT 0,
      default_playlist_enabled INTEGER NOT NULL DEFAULT 1,
      default_playlist_mode TEXT NOT NULL DEFAULT 'shuffle',
      default_playlist_interrupt INTEGER NOT NULL DEFAULT 1,
      pause_fade_enabled INTEGER NOT NULL DEFAULT 1,
      pause_fade_sec REAL NOT NULL DEFAULT 0.8,
      track_fade_enabled INTEGER NOT NULL DEFAULT 0,
      track_fade_mode TEXT NOT NULL DEFAULT 'sequential',
      track_fade_sec REAL NOT NULL DEFAULT 3.0,
      playback_source_mode TEXT NOT NULL DEFAULT 'youtube'
    );

    CREATE TABLE IF NOT EXISTS guild_default_playlists (
      id TEXT PRIMARY KEY,
      guild_id TEXT NOT NULL,
      name TEXT NOT NULL COLLATE NOCASE,
      UNIQUE(guild_id, name)
    );

    CREATE TABLE IF NOT EXISTS guild_default_playlist_tracks (
      id TEXT PRIMARY KEY,
      guild_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      track_key TEXT NOT NULL,
      title TEXT NOT NULL,
      author TEXT NOT NULL,
      url TEXT NOT NULL,
      duration_sec INTEGER NOT NULL DEFAULT 0,
      thumbnail TEXT,
      source TEXT NOT NULL DEFAULT 'youtube',
      added_by_id TEXT NOT NULL DEFAULT 'system',
      added_by_name TEXT NOT NULL DEFAULT 'System',
      added_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_default_playlist_guild_pos
      ON guild_default_playlist_tracks(guild_id, position ASC);

    CREATE TABLE IF NOT EXISTS cache_entries (
      track_key TEXT PRIMARY KEY,
      cache_bucket TEXT NOT NULL DEFAULT 'youtube',
      source_url TEXT NOT NULL,
      title TEXT NOT NULL,
      author TEXT NOT NULL,
      duration_sec INTEGER NOT NULL DEFAULT 0,
      thumbnail TEXT,
      file_path TEXT NOT NULL,
      file_size_bytes INTEGER NOT NULL DEFAULT 0,
      loudness_json TEXT,
      last_accessed_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_cache_last_accessed ON cache_entries(last_accessed_at ASC);

    CREATE TABLE IF NOT EXISTS spotify_cache_metadata (
      relative_path TEXT PRIMARY KEY,
      track_key TEXT,
      title TEXT,
      author TEXT,
      duration_sec INTEGER NOT NULL DEFAULT 0,
      url TEXT,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS action_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      source TEXT NOT NULL,
      action TEXT NOT NULL,
      details TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_action_logs_guild_time ON action_logs(guild_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS guild_queues (
      guild_id TEXT PRIMARY KEY,
      current_track_json TEXT,
      queue_json TEXT NOT NULL DEFAULT '[]',
      loop_mode TEXT NOT NULL DEFAULT 'off',
      volume INTEGER NOT NULL DEFAULT 100,
      updated_at INTEGER NOT NULL
    );
  `);

  const globalCols = db
    .prepare('PRAGMA table_info(global_settings)')
    .all() as Array<{ name: string }>;
  if (!globalCols.some((c) => c.name === 'web_public_url')) {
    db.exec("ALTER TABLE global_settings ADD COLUMN web_public_url TEXT NOT NULL DEFAULT ''");
  }
  if (!globalCols.some((c) => c.name === 'spotify_cache_enabled')) {
    db.exec('ALTER TABLE global_settings ADD COLUMN spotify_cache_enabled INTEGER NOT NULL DEFAULT 1');
  }
  if (!globalCols.some((c) => c.name === 'spotify_cache_max_size_mb')) {
    db.exec('ALTER TABLE global_settings ADD COLUMN spotify_cache_max_size_mb INTEGER NOT NULL DEFAULT 1024');
  }

  const cacheCols = db
    .prepare('PRAGMA table_info(cache_entries)')
    .all() as Array<{ name: string }>;
  if (!cacheCols.some((c) => c.name === 'cache_bucket')) {
    db.exec("ALTER TABLE cache_entries ADD COLUMN cache_bucket TEXT NOT NULL DEFAULT 'youtube'");
    db.exec("UPDATE cache_entries SET cache_bucket = 'spotify' WHERE track_key LIKE 'sp_%'");
  }
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_cache_bucket_last_accessed ON cache_entries(cache_bucket, last_accessed_at ASC)',
  );

  const guildCols = db
    .prepare('PRAGMA table_info(guild_settings)')
    .all() as Array<{ name: string }>;
  if (!guildCols.some((c) => c.name === 'web_access_role_id')) {
    db.exec('ALTER TABLE guild_settings ADD COLUMN web_access_role_id TEXT');
  }
  if (!guildCols.some((c) => c.name === 'web_access_ttl_min')) {
    db.exec('ALTER TABLE guild_settings ADD COLUMN web_access_ttl_min INTEGER NOT NULL DEFAULT 30');
  }
  if (!guildCols.some((c) => c.name === 'control_panel_remove_reactions')) {
    db.exec(
      'ALTER TABLE guild_settings ADD COLUMN control_panel_remove_reactions INTEGER NOT NULL DEFAULT 1',
    );
  }
  if (!guildCols.some((c) => c.name === 'ephemeral_auto_delete_enabled')) {
    db.exec('ALTER TABLE guild_settings ADD COLUMN ephemeral_auto_delete_enabled INTEGER NOT NULL DEFAULT 0');
  }
  if (!guildCols.some((c) => c.name === 'ephemeral_delete_sec')) {
    db.exec('ALTER TABLE guild_settings ADD COLUMN ephemeral_delete_sec INTEGER NOT NULL DEFAULT 10');
  }
  if (!guildCols.some((c) => c.name === 'default_playlist_enabled')) {
    db.exec(
      'ALTER TABLE guild_settings ADD COLUMN default_playlist_enabled INTEGER NOT NULL DEFAULT 1',
    );
  }
  if (!guildCols.some((c) => c.name === 'default_playlist_mode')) {
    db.exec(
      "ALTER TABLE guild_settings ADD COLUMN default_playlist_mode TEXT NOT NULL DEFAULT 'shuffle'",
    );
  }
  if (!guildCols.some((c) => c.name === 'default_playlist_interrupt')) {
    db.exec(
      'ALTER TABLE guild_settings ADD COLUMN default_playlist_interrupt INTEGER NOT NULL DEFAULT 1',
    );
  }
  if (!guildCols.some((c) => c.name === 'require_same_voice_channel')) {
    db.exec(
      'ALTER TABLE guild_settings ADD COLUMN require_same_voice_channel INTEGER NOT NULL DEFAULT 0',
    );
  }
  if (!guildCols.some((c) => c.name === 'pause_fade_enabled')) {
    db.exec(
      'ALTER TABLE guild_settings ADD COLUMN pause_fade_enabled INTEGER NOT NULL DEFAULT 1',
    );
  }
  if (!guildCols.some((c) => c.name === 'pause_fade_sec')) {
    db.exec(
      'ALTER TABLE guild_settings ADD COLUMN pause_fade_sec REAL NOT NULL DEFAULT 0.8',
    );
  }
  if (!guildCols.some((c) => c.name === 'track_fade_enabled')) {
    db.exec(
      'ALTER TABLE guild_settings ADD COLUMN track_fade_enabled INTEGER NOT NULL DEFAULT 0',
    );
  }
  if (!guildCols.some((c) => c.name === 'track_fade_mode')) {
    db.exec(
      "ALTER TABLE guild_settings ADD COLUMN track_fade_mode TEXT NOT NULL DEFAULT 'sequential'",
    );
  }
  if (!guildCols.some((c) => c.name === 'track_fade_sec')) {
    db.exec(
      'ALTER TABLE guild_settings ADD COLUMN track_fade_sec REAL NOT NULL DEFAULT 3.0',
    );
  }
  if (!guildCols.some((c) => c.name === 'playback_source_mode')) {
    db.exec(
      "ALTER TABLE guild_settings ADD COLUMN playback_source_mode TEXT NOT NULL DEFAULT 'youtube'",
    );
  }

  // Upgrade in place so track IDs, metadata and positions survive the migration.
  const trackCols = db.prepare('PRAGMA table_info(guild_default_playlist_tracks)').all();
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!guildCols.some((c) => c.name === 'active_default_playlist_id')) {
      db.exec('ALTER TABLE guild_settings ADD COLUMN active_default_playlist_id TEXT REFERENCES guild_default_playlists(id)');
    }
    if (!trackCols.some((c) => c.name === 'playlist_id')) {
      db.exec(`
        ALTER TABLE guild_default_playlist_tracks ADD COLUMN playlist_id TEXT
          REFERENCES guild_default_playlists(id) ON DELETE CASCADE;
        INSERT OR IGNORE INTO guild_settings (guild_id)
          SELECT DISTINCT guild_id FROM guild_default_playlist_tracks;
        INSERT INTO guild_default_playlists (id, guild_id, name)
          SELECT lower(hex(randomblob(16))), guild_id, '預設歌單' FROM guild_settings;
        UPDATE guild_settings SET active_default_playlist_id = (
          SELECT id FROM guild_default_playlists WHERE guild_id = guild_settings.guild_id
        );
        UPDATE guild_default_playlist_tracks SET playlist_id = (
          SELECT active_default_playlist_id FROM guild_settings
          WHERE guild_id = guild_default_playlist_tracks.guild_id
        );
      `);
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_playlist_tracks_position
        ON guild_default_playlist_tracks(guild_id, playlist_id, position, added_at);
      CREATE TRIGGER IF NOT EXISTS seed_default_playlist AFTER INSERT ON guild_settings
      WHEN NEW.active_default_playlist_id IS NULL
      BEGIN
        INSERT INTO guild_default_playlists (id, guild_id, name)
          VALUES (lower(hex(randomblob(16))), NEW.guild_id, '預設歌單');
        UPDATE guild_settings SET active_default_playlist_id = (
          SELECT id FROM guild_default_playlists WHERE guild_id = NEW.guild_id
        ) WHERE guild_id = NEW.guild_id;
      END;
      COMMIT;
    `);
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  return db;
}
