import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

function parseEnvBoolean(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined) return defaultValue;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return defaultValue;
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return defaultValue;
}

const envSchema = z.object({
  DISCORD_TOKEN: z.string().default(''),
  DISCORD_CLIENT_ID: z.string().default(''),
  DISCORD_DEV_GUILD_ID: z.string().default(''),
  FLUXER_TOKEN: z.string().default(''),
  FLUXER_INSTANCE_URL: z.string().default(''),
  FLUXER_PREFIX: z.string().default('!'),
  FLUXER_AUDIO_BITRATE: z.coerce.number().int().min(48).max(510).default(256),
  FLUXER_STEREO_PROXY: z.string().optional(),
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
  SPOTIFY_ENABLED: z.string().optional(),
  SPOTIFY_CLIENT_ID: z.string().default(''),
  SPOTIFY_BITRATE: z.coerce.number().int().default(320),
  SPOTIFY_CACHE_ENABLED: z.string().optional(),
  SPOTIFY_CACHE_MAX_SIZE_MB: z.coerce.number().int().min(64).max(102400).default(1024),
});

export interface AppConfig {
  discordToken: string;
  discordClientId: string;
  discordDevGuildId: string;
  fluxerToken: string;
  fluxerInstanceUrl: string;
  fluxerPrefix: string;
  fluxerAudioBitrateKbps: number;
  fluxerStereoProxy: boolean;
  webHost: string;
  webPort: number;
  webAdminPassword: string;
  webApiToken: string;
  webSessionSecret: string;
  webPublicUrl: string;
  dataDir: string;
  cacheDir: string;
  spotifyDir: string;
  spotifyCacheDir: string;
  binDir: string;
  dbPath: string;
  defaultCacheMaxSizeMb: number;
  defaultPrecacheConcurrency: number;
  defaultEmptyTimeoutSec: number;
  ytdlpPath: string;
  ffmpegPath: string;
  ytdlpCookiesPath: string;
  spotifyEnabled: boolean;
  spotifyClientId: string;
  spotifyBitrate: 96 | 160 | 320;
  defaultSpotifyCacheEnabled: boolean;
  defaultSpotifyCacheMaxSizeMb: number;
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
  const spotifyDir = path.join(dataDir, 'spotify');
  const spotifyCacheDir = path.join(dataDir, 'spotify-cache');
  const binDir = path.join(dataDir, 'bin');
  const dbPath = path.join(dataDir, 'muse.sqlite');

  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(spotifyDir, { recursive: true });
  fs.mkdirSync(spotifyCacheDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const normalizedBitrate: 96 | 160 | 320 =
    parsed.SPOTIFY_BITRATE === 96 || parsed.SPOTIFY_BITRATE === 160 ? parsed.SPOTIFY_BITRATE : 320;
  const spotifyEnabled = parseEnvBoolean(parsed.SPOTIFY_ENABLED, true);
  const defaultSpotifyCacheEnabled = parseEnvBoolean(parsed.SPOTIFY_CACHE_ENABLED, true);
  const fluxerStereoProxy = parseEnvBoolean(parsed.FLUXER_STEREO_PROXY, true);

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
    fluxerToken: parsed.FLUXER_TOKEN.trim(),
    fluxerInstanceUrl: parsed.FLUXER_INSTANCE_URL.trim().replace(/\/+$/, ''),
    fluxerPrefix: parsed.FLUXER_PREFIX.trim() || '!',
    fluxerAudioBitrateKbps: parsed.FLUXER_AUDIO_BITRATE,
    fluxerStereoProxy,
    webHost: parsed.WEB_HOST,
    webPort,
    webAdminPassword: parsed.WEB_ADMIN_PASSWORD,
    webApiToken,
    webSessionSecret,
    webPublicUrl: parsed.WEB_PUBLIC_URL.trim().replace(/\/+$/, ''),
    dataDir,
    cacheDir,
    spotifyDir,
    spotifyCacheDir,
    binDir,
    dbPath,
    defaultCacheMaxSizeMb: parsed.CACHE_MAX_SIZE_MB,
    defaultPrecacheConcurrency: parsed.PRECACHE_CONCURRENCY,
    defaultEmptyTimeoutSec: parsed.DEFAULT_EMPTY_TIMEOUT_SEC,
    ytdlpPath: parsed.YTDLP_PATH.trim(),
    ffmpegPath: parsed.FFMPEG_PATH.trim(),
    ytdlpCookiesPath: parsed.YTDLP_COOKIES_PATH.trim(),
    spotifyEnabled,
    spotifyClientId: parsed.SPOTIFY_CLIENT_ID.trim(),
    spotifyBitrate: normalizedBitrate,
    defaultSpotifyCacheEnabled,
    defaultSpotifyCacheMaxSizeMb: parsed.SPOTIFY_CACHE_MAX_SIZE_MB,
  };
}
