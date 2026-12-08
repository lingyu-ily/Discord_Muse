import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const envSchema = z.object({
  DISCORD_TOKEN: z.string().default(''),
  DISCORD_CLIENT_ID: z.string().default(''),
  DISCORD_DEV_GUILD_ID: z.string().default(''),
  WEB_HOST: z.string().default('0.0.0.0'),
  WEB_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  SERVER_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  WEB_ADMIN_PASSWORD: z.string().default('changeme123'),
  WEB_API_TOKEN: z.string().default(''),
  WEB_SESSION_SECRET: z.string().default(''),
  WEB_PUBLIC_URL: z.string().default(''),
  DATA_DIR: z.string().default('./data'),
  CACHE_MAX_SIZE_MB: z.coerce.number().int().min(64).max(102400).default(2048),
  PRECACHE_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(2),
  DEFAULT_EMPTY_TIMEOUT_SEC: z.coerce.number().int().min(0).max(86400).default(180),
  YTDLP_PATH: z.string().default(''),
  FFMPEG_PATH: z.string().default(''),
  YTDLP_COOKIES_PATH: z.string().default(''),
});

export interface AppConfig {
  discordToken: string;
  discordClientId: string;
  discordDevGuildId: string;
  webHost: string;
  webPort: number;
  webAdminPassword: string;
  webApiToken: string;
  webSessionSecret: string;
  webPublicUrl: string;
  dataDir: string;
  cacheDir: string;
  binDir: string;
  dbPath: string;
  defaultCacheMaxSizeMb: number;
  defaultPrecacheConcurrency: number;
  defaultEmptyTimeoutSec: number;
  ytdlpPath: string;
  ffmpegPath: string;
  ytdlpCookiesPath: string;
}

function getOrCreateSecret(filePath: string, provided: string): string {
  if (provided.trim().length > 0) {
    return provided.trim();
  }
  if (fs.existsSync(filePath)) {
    const existing = fs.readFileSync(filePath, 'utf8').trim();
    if (existing.length >= 16) return existing;
  }
  const generated = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, generated, { mode: 0o600 });
  return generated;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.parse(env);
  const dataDir = path.resolve(parsed.DATA_DIR);
  const cacheDir = path.join(dataDir, 'cache');
  const binDir = path.join(dataDir, 'bin');
  const dbPath = path.join(dataDir, 'muse.sqlite');

  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const webPort = parsed.WEB_PORT ?? parsed.SERVER_PORT ?? 3000;
  const webSessionSecret = getOrCreateSecret(
    path.join(dataDir, '.session_secret'),
    parsed.WEB_SESSION_SECRET,
  );
  const webApiToken = getOrCreateSecret(
    path.join(dataDir, '.api_token'),
    parsed.WEB_API_TOKEN,
  );

  return {
    discordToken: parsed.DISCORD_TOKEN.trim(),
    discordClientId: parsed.DISCORD_CLIENT_ID.trim(),
    discordDevGuildId: parsed.DISCORD_DEV_GUILD_ID.trim(),
    webHost: parsed.WEB_HOST,
    webPort,
    webAdminPassword: parsed.WEB_ADMIN_PASSWORD,
    webApiToken,
    webSessionSecret,
    webPublicUrl: parsed.WEB_PUBLIC_URL.trim().replace(/\/+$/, ''),
    dataDir,
    cacheDir,
    binDir,
    dbPath,
    defaultCacheMaxSizeMb: parsed.CACHE_MAX_SIZE_MB,
    defaultPrecacheConcurrency: parsed.PRECACHE_CONCURRENCY,
    defaultEmptyTimeoutSec: parsed.DEFAULT_EMPTY_TIMEOUT_SEC,
    ytdlpPath: parsed.YTDLP_PATH.trim(),
    ffmpegPath: parsed.FFMPEG_PATH.trim(),
    ytdlpCookiesPath: parsed.YTDLP_COOKIES_PATH.trim(),
  };
}
