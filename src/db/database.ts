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
      ytdlp_cookies_path TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS guild_settings (
      guild_id TEXT PRIMARY KEY,
      control_channel_id TEXT,
      control_message_id TEXT,
      control_channel_direct_request INTEGER NOT NULL DEFAULT 1,
      control_panel_remove_reactions INTEGER NOT NULL DEFAULT 1,
      action_reply_mode TEXT NOT NULL DEFAULT 'ephemeral',
      action_reply_delete_sec INTEGER NOT NULL DEFAULT 10,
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
      dj_role_id TEXT
    );

    CREATE TABLE IF NOT EXISTS cache_entries (
      track_key TEXT PRIMARY KEY,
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

  const guildCols = db
    .prepare('PRAGMA table_info(guild_settings)')
    .all() as Array<{ name: string }>;
  if (!guildCols.some((c) => c.name === 'control_panel_remove_reactions')) {
    db.exec(
      'ALTER TABLE guild_settings ADD COLUMN control_panel_remove_reactions INTEGER NOT NULL DEFAULT 1',
    );
  }

  return db;
}
