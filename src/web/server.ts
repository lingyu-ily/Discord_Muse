import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import cookieParser from 'cookie-parser';
import express, { type Express, type Request, type Response } from 'express';
import { Server as SocketIOServer } from 'socket.io';
import { z } from 'zod';
import type { CacheManager } from '../audio/cacheManager.js';
import type { GoLibrespotManager } from '../audio/goLibrespotManager.js';
import type { PlayerManager } from '../audio/playerManager.js';
import { buildTrackKey } from '../audio/playlistUrl.js';
import type { SpotifyCacheService } from '../audio/spotifyCache.js';
import { validateQueryForMode, type YtDlpService } from '../audio/ytdlp.js';
import type { AppConfig } from '../config.js';
import type { AppDatabase } from '../db/repositories.js';
import type { DiscordBot } from '../discord/bot.js';
import type { ControlPanelManager } from '../discord/panelManager.js';
import type { PresenceManager } from '../discord/presenceManager.js';
import type { ActionLogService } from '../services/actionLogService.js';
import type { ActionLogEntry, ActionSource, DefaultPlaylistSummary, GuildPlayerSnapshot, LoopMode, Track } from '../types/music.js';
import { formatBytes, formatDuration, truncate } from '../utils/format.js';
import {
  SESSION_COOKIE_NAME,
  createRequireAuthMiddleware,
  getWebSession,
  normalizePublicUrl,
  requireAdminMiddleware,
  requireGuildAccessMiddleware,
  resolveRequestSession,
  safeEqual,
  signGuildSessionToken,
  signSessionToken,
  verifyMagicAccessToken,
  type AuthConfig,
  type WebSession,
} from './auth.js';

export interface WebServerDeps {
  config: AppConfig;
  db: AppDatabase;
  players: PlayerManager;
  cache: CacheManager;
  ytdlp: YtDlpService;
  actionLogs: ActionLogService;
  panelManager: ControlPanelManager;
  presenceManager: PresenceManager;
  bot: Pick<DiscordBot, 'isReady' | 'listGuildSummaries' | 'joinVoiceChannelById'> & {
    client?: { user?: { tag: string; displayAvatarURL?: () => string } | null };
  };
  spotifyManager?: GoLibrespotManager | null;
  spotifyCache?: SpotifyCacheService | null;
  staticDir?: string;
}

const guildSettingsPatchSchema = z.object({
  controlChannelId: z.string().nullable().optional(),
  controlChannelDirectRequest: z.boolean().optional(),
  controlPanelRemoveReactions: z.boolean().optional(),
  actionReplyMode: z.enum(['ephemeral', 'channel', 'channel_autodelete', 'silent']).optional(),
  actionReplyDeleteSec: z.number().int().min(2).max(300).optional(),
  ephemeralAutoDeleteEnabled: z.boolean().optional(),
  ephemeralDeleteSec: z.number().int().min(2).max(300).optional(),
  logChannelId: z.string().nullable().optional(),
  logEnabled: z.boolean().optional(),
  logSources: z.array(z.enum(['discord', 'web', 'system'])).optional(),
  emptyChannelTimeoutSec: z.number().int().min(0).max(86400).optional(),
  autoResumeOnRejoin: z.boolean().optional(),
  voiceStatusEnabled: z.boolean().optional(),
  voiceStatusTemplate: z.string().max(200).optional(),
  defaultVolume: z.number().int().min(0).max(150).optional(),
  normalizeVolume: z.boolean().optional(),
  normalizeTargetLufs: z.number().min(-24).max(-5).optional(),
  maxQueueSize: z.number().int().min(10).max(2000).optional(),
  djRoleId: z.string().nullable().optional(),
  webAccessRoleId: z.string().nullable().optional(),
  webAccessTtlMin: z.number().int().min(5).max(1440).optional(),
  requireSameVoiceChannel: z.boolean().optional(),
  defaultPlaylistEnabled: z.boolean().optional(),
  defaultPlaylistMode: z.enum(['shuffle', 'sequential']).optional(),
  defaultPlaylistInterruptOnRequest: z.boolean().optional(),
  pauseFadeEnabled: z.boolean().optional(),
  pauseFadeSec: z.number().min(0.1).max(5).optional(),
  trackFadeEnabled: z.boolean().optional(),
  trackFadeMode: z.enum(['sequential', 'crossfade']).optional(),
  trackFadeSec: z.number().min(0.5).max(15).optional(),
  playbackSourceMode: z.enum(['youtube', 'spotify', 'dual']).optional(),
});

const globalSettingsPatchSchema = z.object({
  rpcPresenceEnabled: z.boolean().optional(),
  rpcActivityType: z.enum(['Listening', 'Playing', 'Watching', 'Custom']).optional(),
  rpcTemplate: z.string().max(128).optional(),
  rpcIdleText: z.string().max(128).optional(),
  cacheEnabled: z.boolean().optional(),
  cacheMaxSizeMb: z.number().int().min(64).max(102400).optional(),
  precacheConcurrency: z.number().int().min(1).max(8).optional(),
  ytdlpCookiesPath: z.string().max(500).optional(),
  spotifyCacheEnabled: z.boolean().optional(),
  spotifyCacheMaxSizeMb: z.number().int().min(64).max(102400).optional(),
  webPublicUrl: z
    .string()
    .max(300)
    .refine((val) => val.trim() === '' || normalizePublicUrl(val) !== null, {
      message: '公開網址必須為有效的 http:// 或 https:// 網址。',
    })
    .optional(),
});

const enqueueItemSchema = z.object({
  trackKey: z.string().optional(),
  title: z.string().min(1),
  author: z.string().default('未知作者'),
  url: z.string().url(),
  durationSec: z.number().int().min(0).default(0),
  thumbnail: z.string().nullable().optional(),
  source: z.string().default('web'),
});

export function createWebServer(deps: WebServerDeps) {
  const {
    config,
    db,
    players,
    cache,
    ytdlp,
    actionLogs,
    panelManager,
    presenceManager,
    bot,
    spotifyManager = null,
    spotifyCache = null,
  } = deps;

  const authConfig: AuthConfig = {
    adminPassword: config.webAdminPassword,
    apiToken: config.webApiToken,
    sessionSecret: config.webSessionSecret,
  };

  const app: Express = express();
  app.use(express.json({ limit: '2mb' }));
  app.use(cookieParser());

  const httpServer = http.createServer(app);
  const io = new SocketIOServer(httpServer, {
    cors: { origin: true, credentials: true },
  });

  const isHttpsRequest = (req: Request): boolean => {
    const forwardedProto = req.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    return req.secure || forwardedProto === 'https';
  };

  const getWebActor = (res: Response): { id: string; name: string } => {
    const session = getWebSession(res);
    return {
      id: session?.actorId ?? 'web-admin',
      name: session?.actorName ?? 'Web Admin',
    };
  };

  // Socket.IO authentication middleware
  io.use((socket, next) => {
    const authToken = typeof socket.handshake.auth?.token === 'string' ? socket.handshake.auth.token : '';
    const headers: Record<string, string | string[] | undefined> = { ...socket.handshake.headers };
    if (authToken && !headers.authorization) {
      headers.authorization = `Bearer ${authToken}`;
    }
    const session = resolveRequestSession({ headers }, authConfig);
    if (session) {
      socket.data.session = session;
      next();
    } else {
      next(new Error('UNAUTHORIZED'));
    }
  });

  io.on('connection', (socket) => {
    const session = socket.data.session as WebSession | undefined;
    let expiryTimer: ReturnType<typeof setTimeout> | null = null;

    if (session && session.scope === 'guild') {
      const remainingMs = Math.max(0, session.exp - Date.now());
      if (remainingMs <= 0) {
        socket.disconnect(true);
        return;
      }
      expiryTimer = setTimeout(() => {
        socket.disconnect(true);
      }, Math.min(remainingMs, 2_147_483_647));
      expiryTimer.unref?.();
      socket.on('disconnect', () => {
        if (expiryTimer) clearTimeout(expiryTimer);
      });
    }

    socket.on('guild:subscribe', (guildId: string) => {
      if (typeof guildId !== 'string' || !guildId) return;
      if (!session || session.exp <= Date.now()) {
        socket.disconnect(true);
        return;
      }
      if (session.scope === 'guild' && session.guildId !== guildId) {
        return;
      }
      for (const room of socket.rooms) {
        if (room.startsWith('guild:')) socket.leave(room);
      }
      socket.join(`guild:${guildId}`);
      socket.emit('player:state', players.getOrCreate(guildId).getSnapshot());
    });
  });

  const onState = (snap: GuildPlayerSnapshot) => {
    io.to(`guild:${snap.guildId}`).emit('player:state', snap);
  };
  const onTick = (snap: GuildPlayerSnapshot) => {
    io.to(`guild:${snap.guildId}`).emit('player:state', snap);
  };
  const onLog = (entry: ActionLogEntry) => {
    io.to(`guild:${entry.guildId}`).emit('action:log', entry);
  };

  players.on('stateUpdate', onState);
  players.on('tick', onTick);
  actionLogs.on('log', onLog);

  // ==================== Public Auth & Health Endpoints ====================

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      discordReady: bot.isReady(),
      uptimeSec: Math.floor(process.uptime()),
    });
  });

  app.post('/api/auth/login', (req, res) => {
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const valid =
      (password.length > 0 && safeEqual(password, authConfig.adminPassword)) ||
      (password.length > 0 && authConfig.apiToken.length > 0 && safeEqual(password, authConfig.apiToken));

    if (!valid) {
      res.status(401).json({ error: '密碼或 API Token 錯誤。' });
      return;
    }

    const token = signSessionToken(authConfig.sessionSecret);
    res.cookie(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isHttpsRequest(req),
      maxAge: 7 * 24 * 60 * 60 * 1000,
      path: '/',
    });
    res.json({ ok: true });
  });

  app.get('/api/auth/magic', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');

    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const verified = verifyMagicAccessToken(token, authConfig.sessionSecret);
    if (!verified) {
      res.redirect(302, '/?authError=expired');
      return;
    }

    const remainingMs = Math.max(0, verified.exp - Date.now());
    const sessionToken = signGuildSessionToken(authConfig.sessionSecret, {
      guildId: verified.guildId,
      userId: verified.userId,
      username: verified.username,
      expiresAt: verified.exp,
    });

    res.cookie(SESSION_COOKIE_NAME, sessionToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isHttpsRequest(req),
      maxAge: remainingMs,
      path: '/',
    });

    await actionLogs
      .log({
        guildId: verified.guildId,
        actorId: verified.userId,
        actorName: verified.username,
        source: 'web',
        action: '限時連結登入網頁後台',
        details: `透過 Discord 限時連結登入（剩餘約 ${Math.max(1, Math.ceil(remainingMs / 60_000))} 分鐘）`,
      })
      .catch(() => undefined);

    res.redirect(302, '/');
  });

  app.post('/api/auth/logout', (_req, res) => {
    res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    res.json({ ok: true });
  });

  app.get('/api/auth/me', (req, res) => {
    const session = resolveRequestSession(req, authConfig);
    if (!session) {
      res.json({
        authenticated: false,
        scope: null,
        guildId: null,
        actorId: null,
        actorName: null,
        expiresAt: null,
      });
      return;
    }
    res.json({
      authenticated: true,
      scope: session.scope,
      guildId: session.scope === 'guild' ? session.guildId : null,
      actorId: session.actorId,
      actorName: session.actorName,
      expiresAt: session.exp === Number.MAX_SAFE_INTEGER ? null : session.exp,
    });
  });

  // ==================== Protected API Router ====================

  const api = express.Router();
  api.use(createRequireAuthMiddleware(authConfig));
  api.use('/guilds/:guildId', requireGuildAccessMiddleware);
  api.use('/global', requireAdminMiddleware);
  api.use('/cache', requireAdminMiddleware);
  api.use('/spotify/cache', requireAdminMiddleware);
  api.use('/spotify/restart', requireAdminMiddleware);
  api.use('/spotify/reset-auth', requireAdminMiddleware);

  api.get('/bot', (_req, res) => {
    const user = bot.client?.user;
    const session = getWebSession(res);
    res.json({
      ready: bot.isReady(),
      tag: user?.tag ?? null,
      avatarUrl: user?.displayAvatarURL?.() ?? null,
      apiTokenHint:
        session?.scope === 'admin' && authConfig.apiToken
          ? `${authConfig.apiToken.slice(0, 6)}••••`
          : null,
    });
  });

  api.get('/guilds', (_req, res) => {
    const session = getWebSession(res);
    const allGuilds = bot.listGuildSummaries();
    const guilds =
      session?.scope === 'guild'
        ? allGuilds.filter((g) => g.id === session.guildId)
        : allGuilds;
    res.json({ guilds });
  });

  api.get('/guilds/:guildId/state', (req, res) => {
    const snap = players.getOrCreate(req.params.guildId).getSnapshot();
    res.json(snap);
  });

  api.post('/guilds/:guildId/voice/join', async (req, res) => {
    const channelId = typeof req.body?.channelId === 'string' ? req.body.channelId : '';
    if (!channelId) {
      res.status(400).json({ error: '請提供 channelId。' });
      return;
    }
    try {
      const actor = getWebActor(res);
      const { channelName } = await bot.joinVoiceChannelById(req.params.guildId, channelId);
      await actionLogs.log({
        guildId: req.params.guildId,
        actorId: actor.id,
        actorName: actor.name,
        source: 'web',
        action: '加入語音頻道',
        details: `從網頁後台加入語音頻道「${channelName}」`,
      });
      res.json({ ok: true, state: players.getOrCreate(req.params.guildId).getSnapshot() });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  api.post('/guilds/:guildId/voice/leave', async (req, res) => {
    const actor = getWebActor(res);
    const player = players.getOrCreate(req.params.guildId);
    player.disconnect(false);
    await actionLogs.log({
      guildId: req.params.guildId,
      actorId: actor.id,
      actorName: actor.name,
      source: 'web',
      action: '離開語音頻道',
      details: '從網頁後台離開語音頻道（保留佇列）',
    });
    res.json({ ok: true, state: player.getSnapshot() });
  });

  api.post('/guilds/:guildId/player/resolve', async (req, res) => {
    const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
    if (!query) {
      res.status(400).json({ error: '請輸入音樂網址或關鍵字。' });
      return;
    }
    try {
      const actor = getWebActor(res);
      const settings = db.getGuildSettings(req.params.guildId);
      const { query: resolvedQuery, analysis } = await ytdlp.prepareQuery(query);
      const modeErr = validateQueryForMode(analysis, settings.playbackSourceMode);
      if (modeErr) {
        res.status(400).json({ error: modeErr });
        return;
      }

      if (analysis.isPlaylist) {
        const playlist = await ytdlp.inspectPlaylist(resolvedQuery);
        res.json({ type: 'playlist', playlist });
        return;
      }

      const requestedSearchSource =
        req.body?.searchSource === 'spotify' || req.body?.searchSource === 'youtube'
          ? (req.body.searchSource as 'spotify' | 'youtube')
          : 'auto';

      if (!analysis.isUrl && req.body?.mode === 'search') {
        let searchSource: 'youtube' | 'spotify';
        if (requestedSearchSource === 'auto') {
          searchSource = settings.playbackSourceMode === 'spotify' ? 'spotify' : 'youtube';
        } else {
          if (requestedSearchSource === 'spotify' && settings.playbackSourceMode === 'youtube') {
            res.status(400).json({
              error: '目前為 YouTube 模式，請先切換至「Spotify 模式」或「雙模式」才能搜尋 Spotify。',
            });
            return;
          }
          if (requestedSearchSource === 'youtube' && settings.playbackSourceMode === 'spotify') {
            res.status(400).json({
              error: '目前為 Spotify 模式，若需搜尋 YouTube 請切換為「雙模式」。',
            });
            return;
          }
          searchSource = requestedSearchSource;
        }
        const results = await ytdlp.searchTracks(resolvedQuery, 10, searchSource);
        res.json({ type: 'search', results, source: searchSource });
        return;
      }

      const track = await ytdlp.resolveSingleTrack(resolvedQuery, actor, {
        sourceMode:
          !analysis.isUrl && requestedSearchSource === 'spotify' && settings.playbackSourceMode === 'dual'
            ? 'spotify'
            : settings.playbackSourceMode,
      });
      res.json({ type: 'track', track });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  api.post('/guilds/:guildId/spotify/connect', async (req, res) => {
    const guildId = req.params.guildId;
    const player = players.getOrCreate(guildId);
    const voiceChannelId =
      typeof req.body?.voiceChannelId === 'string' ? req.body.voiceChannelId : '';

    try {
      const settings = db.getGuildSettings(guildId);
      if (settings.playbackSourceMode === 'youtube') {
        res.status(400).json({
          error: '目前伺服器為 YouTube 模式，請先於「伺服器設定」切換至 Spotify 模式或雙模式。',
        });
        return;
      }
      if (!player.getVoiceChannelId() && voiceChannelId) {
        await bot.joinVoiceChannelById(guildId, voiceChannelId);
      }
      await player.startSpotifyConnectMode();
      const actor = getWebActor(res);
      await actionLogs.log({
        guildId,
        actorId: actor.id,
        actorName: actor.name,
        source: 'web',
        action: '開啟 Spotify Connect 投放',
        details: '從網頁後台開啟 Spotify Connect 投放模式',
      });
      res.json({ ok: true, state: player.getSnapshot() });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  api.post('/guilds/:guildId/spotify/disconnect', async (req, res) => {
    const guildId = req.params.guildId;
    const player = players.getOrCreate(guildId);
    player.stopSpotifyConnectMode(true);
    const actor = getWebActor(res);
    await actionLogs.log({
      guildId,
      actorId: actor.id,
      actorName: actor.name,
      source: 'web',
      action: '關閉 Spotify Connect 投放',
      details: '從網頁後台關閉 Spotify Connect 投放模式',
    });
    res.json({ ok: true, state: player.getSnapshot() });
  });

  api.post('/guilds/:guildId/player/enqueue', async (req, res) => {
    const schema = z.object({
      tracks: z.array(enqueueItemSchema).min(1).max(200),
      playNext: z.boolean().optional(),
      voiceChannelId: z.string().optional(),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: '曲目資料格式不正確。', issues: parsed.error.issues });
      return;
    }

    const guildId = req.params.guildId;
    const player = players.getOrCreate(guildId);

    try {
      const actor = getWebActor(res);
      if (!player.getVoiceChannelId() && parsed.data.voiceChannelId) {
        await bot.joinVoiceChannelById(guildId, parsed.data.voiceChannelId);
      }

      const now = Date.now();
      const tracks: Track[] = parsed.data.tracks.map((item) => ({
        id: crypto.randomUUID(),
        trackKey: item.trackKey || buildTrackKey(item.url),
        title: item.title,
        author: item.author,
        url: item.url,
        durationSec: item.durationSec,
        thumbnail: item.thumbnail ?? null,
        source: item.source,
        requesterId: actor.id,
        requesterName: actor.name,
        addedAt: now,
        cacheState: 'idle',
        cacheProgress: 0,
      }));

      const { added, rejectedCount } = player.enqueue(tracks, parsed.data.playNext ?? false);
      const summary =
        added.length === 1
          ? `加入「${truncate(added[0].title, 60)}」(${formatDuration(added[0].durationSec)})`
          : `批次加入 ${added.length} 首曲目${rejectedCount > 0 ? `（略過 ${rejectedCount} 首）` : ''}`;

      await actionLogs.log({
        guildId,
        actorId: actor.id,
        actorName: actor.name,
        source: 'web',
        action: parsed.data.playNext ? '插播點歌' : '新增歌曲至佇列',
        details: summary,
      });

      res.json({ ok: true, addedCount: added.length, rejectedCount, state: player.getSnapshot() });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  api.post('/guilds/:guildId/player/control', async (req, res) => {
    const guildId = req.params.guildId;
    const player = players.getOrCreate(guildId);
    const action = typeof req.body?.action === 'string' ? req.body.action : '';
    const value = req.body?.value;

    try {
      let details = '';
      switch (action) {
        case 'pause':
          player.pause();
          details = '暫停播放';
          break;
        case 'resume':
          player.resume();
          details = '繼續播放';
          break;
        case 'toggle': {
          const st = player.togglePause();
          details = st === 'paused' ? '暫停播放' : '繼續播放';
          break;
        }
        case 'skip': {
          const cnt = typeof value === 'number' ? value : 1;
          const skipped = await player.skip(cnt);
          details = skipped ? `跳過「${truncate(skipped.title, 50)}」` : '跳過';
          break;
        }
        case 'previous': {
          const prev = await player.previous();
          details = prev ? `切換至「${truncate(prev.title, 50)}」` : '重播';
          break;
        }
        case 'stop':
          player.stop();
          details = '停止播放並清空佇列';
          break;
        case 'seek': {
          const sec = Number(value);
          if (!Number.isFinite(sec) || sec < 0) {
            res.status(400).json({ error: '無效的跳轉秒數。' });
            return;
          }
          await player.seek(sec);
          details = `跳轉至 ${formatDuration(sec)}`;
          break;
        }
        case 'volume': {
          const vol = player.setVolume(Number(value));
          details = `音量設為 ${vol}%`;
          break;
        }
        case 'loop': {
          const mode = (['off', 'track', 'queue'].includes(value) ? value : 'off') as LoopMode;
          player.setLoopMode(mode);
          details = `循環模式設為 ${mode}`;
          break;
        }
        case 'shuffle': {
          const n = player.shuffleQueue();
          details = `隨機打亂 ${n} 首佇列曲目`;
          break;
        }
        case 'clear': {
          const n = player.clearQueue();
          details = `清空 ${n} 首佇列曲目`;
          break;
        }
        default:
          res.status(400).json({ error: `不支援的控制指令：${action}` });
          return;
      }

      const actor = getWebActor(res);
      await actionLogs.log({
        guildId,
        actorId: actor.id,
        actorName: actor.name,
        source: 'web',
        action: `播放控制 (${action})`,
        details,
      });

      res.json({ ok: true, state: player.getSnapshot() });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  api.post('/guilds/:guildId/queue/remove', async (req, res) => {
    const guildId = req.params.guildId;
    const player = players.getOrCreate(guildId);
    const ids = Array.isArray(req.body?.ids) ? (req.body.ids as string[]) : null;
    const indices = Array.isArray(req.body?.indices) ? (req.body.indices as number[]) : null;

    const removed = ids
      ? player.removeTracksByIds(ids)
      : indices
        ? player.removeTracksByIndices(indices)
        : [];

    if (removed.length > 0) {
      const actor = getWebActor(res);
      await actionLogs.log({
        guildId,
        actorId: actor.id,
        actorName: actor.name,
        source: 'web',
        action: '從佇列移除曲目',
        details: `移除 ${removed.length} 首：${removed.slice(0, 3).map((t) => truncate(t.title, 35)).join('、')}`,
      });
    }

    res.json({ ok: true, removedCount: removed.length, state: player.getSnapshot() });
  });

  api.post('/guilds/:guildId/queue/move', async (req, res) => {
    const from = Number(req.body?.from);
    const to = Number(req.body?.to);
    const player = players.getOrCreate(req.params.guildId);
    const ok = player.moveTrack(from, to);
    if (!ok) {
      res.status(400).json({ error: '無效的佇列索引。' });
      return;
    }
    const actor = getWebActor(res);
    await actionLogs.log({
      guildId: req.params.guildId,
      actorId: actor.id,
      actorName: actor.name,
      source: 'web',
      action: '調整佇列順序',
      details: `將第 ${from + 1} 首移動至第 ${to + 1} 首`,
    });
    res.json({ ok: true, state: player.getSnapshot() });
  });

  // ==================== Default Playlist Endpoints ====================

  const buildDefaultPlaylistResponse = (guildId: string, playlistId = db.activeDefaultPlaylistId(guildId)) => {
    const s = db.getGuildSettings(guildId);
    const tracks = db.listDefaultPlaylistTracks(guildId, playlistId).map((t) => {
      const st = cache.getTrackCacheStatus(t.trackKey);
      return { ...t, cacheState: st.state, cacheProgress: st.progress };
    });
    return {
      playlists: db.listDefaultPlaylists(guildId),
      playlistId,
      settings: {
        defaultPlaylistEnabled: s.defaultPlaylistEnabled,
        defaultPlaylistMode: s.defaultPlaylistMode,
        defaultPlaylistInterruptOnRequest: s.defaultPlaylistInterruptOnRequest,
      },
      tracks,
      state: players.getOrCreate(guildId).getSnapshot(),
    };
  };

  const managementSchema = z.discriminatedUnion('action', [
    z.object({ action: z.literal('create'), name: z.string() }),
    z.object({ action: z.literal('rename'), playlistId: z.string().min(1), name: z.string() }),
    z.object({ action: z.literal('delete'), playlistId: z.string().min(1) }),
    z.object({ action: z.literal('activate'), playlistId: z.string().min(1) }),
  ]);

  api.post('/guilds/:guildId/default-playlist/manage', async (req, res) => {
    const { guildId } = req.params;
    const parsed = managementSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: '請提供歌單名稱或指定歌單。' });
      return;
    }
    const op = parsed.data;
    const player = players.getOrCreate(guildId);
    const actor = getWebActor(res);
    try {
      let target: DefaultPlaylistSummary;
      let action: string;
      let changed = true;
      if (op.action === 'create') {
        target = db.createDefaultPlaylist(guildId, op.name);
        action = '新增預設歌單';
      } else {
        target = db.getDefaultPlaylist(guildId, op.playlistId);
        if (op.action === 'rename') {
          target = db.renameDefaultPlaylist(guildId, target.id, op.name);
          if (target.id === db.activeDefaultPlaylistId(guildId)) player.notifyPlaylistRenamed();
          action = '重新命名預設歌單';
        } else if (op.action === 'delete') {
          db.deleteDefaultPlaylist(guildId, target.id);
          action = '刪除預設歌單';
        } else {
          changed = player.selectDefaultPlaylist(target.id);
          action = '切換預設歌單';
        }
      }
      if (changed) {
        await actionLogs.log({
          guildId, actorId: actor.id, actorName: actor.name, source: 'web',
          action, details: `「${target.name}」（${target.trackCount} 首）`,
        });
      }
      res.json(buildDefaultPlaylistResponse(guildId, op.action === 'delete' ? undefined : target.id));
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  });

  // Pin each operation to the requested playlist. Legacy calls omit the ID.
  api.use('/guilds/:guildId/default-playlist', (req, res, next) => {
    const { guildId } = req.params;
    const id = req.query.playlistId;
    if (id !== undefined && (typeof id !== 'string' || !id)) {
      res.status(400).json({ error: '歌單 ID 格式不正確。' });
      return;
    }
    try {
      res.locals.playlist = db.getDefaultPlaylist(guildId, id);
    } catch {
      res.status(404).json({ error: '找不到這份歌單，請重新整理。' });
      return;
    }
    next();
  });

  api.get('/guilds/:guildId/default-playlist', (req, res) => {
    res.json(buildDefaultPlaylistResponse(req.params.guildId, res.locals.playlist.id));
  });

  api.post('/guilds/:guildId/default-playlist/tracks', async (req, res) => {
    const playlist = res.locals.playlist as DefaultPlaylistSummary;
    const schema = z.object({
      tracks: z.array(enqueueItemSchema).min(1).max(500),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: '曲目資料格式不正確。', issues: parsed.error.issues });
      return;
    }

    const guildId = req.params.guildId;
    const actor = getWebActor(res);
    const now = Date.now();
    const { added, skippedDuplicates, rejectedLimit } = db.addDefaultPlaylistTracks(
      guildId,
      parsed.data.tracks.map((item) => ({
        trackKey: item.trackKey || buildTrackKey(item.url),
        title: item.title,
        author: item.author,
        url: item.url,
        durationSec: item.durationSec,
        thumbnail: item.thumbnail ?? null,
        source: item.source,
        addedById: actor.id,
        addedByName: actor.name,
        addedAt: now,
      })),
      playlist.id,
    );

    const player = players.getOrCreate(guildId);
    player.onDefaultPlaylistChanged(playlist.id);
    panelManager.scheduleRefresh(guildId, 200);

    if (added.length > 0) {
      const summary =
        added.length === 1
          ? `新增「${truncate(added[0].title, 60)}」至預設播放清單`
          : `新增 ${added.length} 首曲目至預設播放清單`;
      await actionLogs.log({
        guildId,
        actorId: actor.id,
        actorName: actor.name,
        source: 'web',
        action: '新增預設播放清單曲目',
        details: `「${playlist.name}」${summary}`,
      });
    }

    res.json({
      ok: true,
      addedCount: added.length,
      skippedDuplicates,
      rejectedLimit,
      ...buildDefaultPlaylistResponse(guildId, playlist.id),
    });
  });

  api.post('/guilds/:guildId/default-playlist/remove', async (req, res) => {
    const playlist = res.locals.playlist as DefaultPlaylistSummary;
    const guildId = req.params.guildId;
    const ids = Array.isArray(req.body?.ids) ? (req.body.ids as string[]) : null;
    const indices = Array.isArray(req.body?.indices) ? (req.body.indices as number[]) : null;

    let targetIds: string[] = [];
    if (ids) {
      targetIds = ids;
    } else if (indices) {
      const list = db.listDefaultPlaylistTracks(guildId, playlist.id);
      targetIds = indices
        .filter((i) => Number.isInteger(i) && i >= 0 && i < list.length)
        .map((i) => list[i].id);
    }

    const removed = db.removeDefaultPlaylistTracks(guildId, targetIds, playlist.id);
    const player = players.getOrCreate(guildId);
    player.onDefaultPlaylistChanged(playlist.id);
    panelManager.scheduleRefresh(guildId, 200);

    if (removed.length > 0) {
      const actor = getWebActor(res);
      await actionLogs.log({
        guildId,
        actorId: actor.id,
        actorName: actor.name,
        source: 'web',
        action: '移除預設播放清單曲目',
        details: `「${playlist.name}」移除 ${removed.length} 首：${removed.slice(0, 3).map((t) => truncate(t.title, 35)).join('、')}`,
      });
    }

    res.json({
      ok: true,
      removedCount: removed.length,
      ...buildDefaultPlaylistResponse(guildId, playlist.id),
    });
  });

  api.post('/guilds/:guildId/default-playlist/move', async (req, res) => {
    const playlist = res.locals.playlist as DefaultPlaylistSummary;
    const guildId = req.params.guildId;
    const from = Number(req.body?.from);
    const to = Number(req.body?.to);
    const ok = db.moveDefaultPlaylistTrack(guildId, from, to, playlist.id);
    if (!ok) {
      res.status(400).json({ error: '無效的預設播放清單索引。' });
      return;
    }
    players.getOrCreate(guildId).onDefaultPlaylistChanged(playlist.id);
    const actor = getWebActor(res);
    await actionLogs.log({
      guildId,
      actorId: actor.id,
      actorName: actor.name,
      source: 'web',
      action: '調整預設播放清單順序',
      details: `「${playlist.name}」將第 ${from + 1} 首移動至第 ${to + 1} 首`,
    });
    res.json({ ok: true, ...buildDefaultPlaylistResponse(guildId, playlist.id) });
  });

  api.post('/guilds/:guildId/default-playlist/clear', async (req, res) => {
    const playlist = res.locals.playlist as DefaultPlaylistSummary;
    const guildId = req.params.guildId;
    const removedCount = db.clearDefaultPlaylist(guildId, playlist.id);
    players.getOrCreate(guildId).onDefaultPlaylistChanged(playlist.id);
    panelManager.scheduleRefresh(guildId, 200);
    const actor = getWebActor(res);
    await actionLogs.log({
      guildId,
      actorId: actor.id,
      actorName: actor.name,
      source: 'web',
      action: '清空預設播放清單',
      details: `「${playlist.name}」已清空 ${removedCount} 首曲目`,
    });
    res.json({ ok: true, removedCount, ...buildDefaultPlaylistResponse(guildId, playlist.id) });
  });

  api.post('/guilds/:guildId/default-playlist/play', async (req, res) => {
    const guildId = req.params.guildId;
    const player = players.getOrCreate(guildId);
    const voiceChannelId =
      typeof req.body?.voiceChannelId === 'string' ? req.body.voiceChannelId : '';

    try {
      if (res.locals.playlist.id !== db.activeDefaultPlaylistId(guildId)) {
        res.status(409).json({ error: '請先將這份歌單設為使用中。' });
        return;
      }
      if (!player.getVoiceChannelId() && voiceChannelId) {
        await bot.joinVoiceChannelById(guildId, voiceChannelId);
      }
      if (res.locals.playlist.id !== db.activeDefaultPlaylistId(guildId)) {
        res.status(409).json({ error: '使用中的歌單已變更，請先確認要播放的歌單。' });
        return;
      }
      const result = player.startDefaultPlaylist();
      if (result === 'started') {
        const actor = getWebActor(res);
        await actionLogs.log({
          guildId,
          actorId: actor.id,
          actorName: actor.name,
          source: 'web',
          action: '播放預設播放清單',
          details: '從網頁後台啟動預設播放清單播放',
        });
      }
      res.json({ ok: true, result, state: player.getSnapshot() });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  api.get('/guilds/:guildId/settings', (req, res) => {
    res.json(db.getGuildSettings(req.params.guildId));
  });

  api.put('/guilds/:guildId/settings', async (req, res) => {
    const parsed = guildSettingsPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: '設定參數格式錯誤。', issues: parsed.error.issues });
      return;
    }
    const guildId = req.params.guildId;
    const prev = db.getGuildSettings(guildId);
    const updated = db.updateGuildSettings(guildId, parsed.data);

    const normChanged =
      prev.normalizeVolume !== updated.normalizeVolume ||
      prev.normalizeTargetLufs !== updated.normalizeTargetLufs;

    players.getOrCreate(guildId).onSettingsChanged(normChanged);
    presenceManager.refreshAll();
    panelManager.scheduleRefresh(guildId, 200);

    const actor = getWebActor(res);
    await actionLogs.log({
      guildId,
      actorId: actor.id,
      actorName: actor.name,
      source: 'web',
      action: '更新伺服器設定',
      details: Object.keys(parsed.data).join(', '),
    });

    res.json(updated);
  });

  api.post('/guilds/:guildId/control-panel/deploy', async (req, res) => {
    const channelId = typeof req.body?.channelId === 'string' ? req.body.channelId : '';
    if (!channelId) {
      res.status(400).json({ error: '請選擇目標文字頻道。' });
      return;
    }
    try {
      const result = await panelManager.deployControlPanel(req.params.guildId, channelId);
      const actor = getWebActor(res);
      await actionLogs.log({
        guildId: req.params.guildId,
        actorId: actor.id,
        actorName: actor.name,
        source: 'web',
        action: '部署播放狀態控制面板',
        details: `頻道 ID：${channelId}`,
      });
      res.json({ ok: true, ...result, settings: db.getGuildSettings(req.params.guildId) });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  api.get('/guilds/:guildId/logs', (req, res) => {
    const limit = Number(req.query.limit ?? 50);
    const offset = Number(req.query.offset ?? 0);
    const source = (typeof req.query.source === 'string' ? req.query.source : 'all') as ActionSource | 'all';
    const search = typeof req.query.search === 'string' ? req.query.search : '';
    const logs = db.listActionLogs(req.params.guildId, { limit, offset, source, search });
    res.json({ logs });
  });

  // Global & RPC & Cache endpoints
  api.get('/global/settings', (_req, res) => {
    res.json(db.getGlobalSettings());
  });

  api.put('/global/settings', async (req, res) => {
    const parsed = globalSettingsPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: '全域設定格式錯誤。', issues: parsed.error.issues });
      return;
    }
    const prev = db.getGlobalSettings();
    const updated = db.updateGlobalSettings(parsed.data);
    presenceManager.refreshAll();
    cache.enforceQuota();

    const spotifyCacheChanged =
      prev.spotifyCacheEnabled !== updated.spotifyCacheEnabled ||
      prev.spotifyCacheMaxSizeMb !== updated.spotifyCacheMaxSizeMb;
    if (spotifyCacheChanged && spotifyManager) {
      void spotifyManager.applyCacheSettings().catch(() => undefined);
    }

    res.json(updated);
  });

  // Spotify engine status, auth management, and independent Spotify cache endpoints
  api.get('/spotify/status', (_req, res) => {
    const session = getWebSession(res);
    const isAdmin = session?.scope === 'admin';
    if (!spotifyManager) {
      res.json({
        enabled: false,
        supportedPlatform: process.platform === 'linux' || process.platform === 'darwin',
        state: 'disabled',
        deviceName: config.spotifyDeviceName,
        authMode: config.spotifyAuthMode,
        bitrate: config.spotifyBitrate,
        pairingUrl: null,
        pairingCode: null,
        accountUsername: null,
        lastError: null,
        activeGuildId: null,
        activeMode: 'idle',
      });
      return;
    }
    const st = spotifyManager.getStatus();
    res.json({
      ...st,
      pairingUrl: isAdmin ? st.pairingUrl : null,
      pairingCode: isAdmin ? st.pairingCode : null,
    });
  });

  api.post('/spotify/restart', async (_req, res) => {
    if (!spotifyManager) {
      res.status(400).json({ error: 'Spotify 直連模組未啟用。' });
      return;
    }
    try {
      await spotifyManager.restart();
      res.json({ ok: true, status: spotifyManager.getStatus() });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  api.post('/spotify/reset-auth', async (_req, res) => {
    if (!spotifyManager) {
      res.status(400).json({ error: 'Spotify 直連模組未啟用。' });
      return;
    }
    try {
      await spotifyManager.resetCredentials();
      res.json({ ok: true, status: spotifyManager.getStatus() });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  api.get('/spotify/cache', (_req, res) => {
    if (!spotifyCache) {
      const globalSettings = db.getGlobalSettings();
      res.json({
        enabled: globalSettings.spotifyCacheEnabled,
        cacheDir: config.spotifyCacheDir,
        totalBytes: 0,
        maxBytes: globalSettings.spotifyCacheMaxSizeMb * 1024 * 1024,
        fileCount: 0,
        entries: [],
      });
      return;
    }
    res.json(spotifyCache.getStats());
  });

  api.post('/spotify/cache/clear', async (_req, res) => {
    if (!spotifyCache) {
      res.status(400).json({ error: 'Spotify 快取服務未初始化。' });
      return;
    }
    try {
      const wasRunning = Boolean(spotifyManager?.isReady());
      const result = await spotifyCache.clearCache({
        beforeClear: async () => {
          if (spotifyManager && wasRunning) {
            await spotifyManager.stop();
          }
        },
        afterClear: async () => {
          if (spotifyManager && wasRunning) {
            void spotifyManager.start();
          }
        },
      });
      res.json({
        ok: true,
        ...result,
        freedFormatted: formatBytes(result.freedBytes),
        stats: spotifyCache.getStats(),
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  api.delete('/spotify/cache/file', (req, res) => {
    if (!spotifyCache) {
      res.status(400).json({ error: 'Spotify 快取服務未初始化。' });
      return;
    }
    const rawPath =
      typeof req.query.path === 'string'
        ? req.query.path
        : typeof req.body?.relativePath === 'string'
          ? req.body.relativePath
          : '';
    if (!rawPath.trim()) {
      res.status(400).json({ error: '請指定要刪除的 Spotify 快取檔案路徑。' });
      return;
    }
    try {
      const removed = spotifyCache.deleteEntry(rawPath);
      res.json({ ok: removed, stats: spotifyCache.getStats() });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  api.get('/cache', (_req, res) => {
    res.json(cache.getStats());
  });

  api.post('/cache/prune', (_req, res) => {
    const result = cache.pruneUnused();
    res.json({
      ok: true,
      ...result,
      freedFormatted: formatBytes(result.freedBytes),
      stats: cache.getStats(),
    });
  });

  api.delete('/cache/:trackKey', (req, res) => {
    try {
      const removed = cache.deleteEntry(req.params.trackKey);
      res.json({ ok: removed, stats: cache.getStats() });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.use('/api', api);

  // Serve built React SPA if present
  const resolvedStaticDir = deps.staticDir ?? path.resolve(process.cwd(), 'dist', 'public');
  if (fs.existsSync(resolvedStaticDir)) {
    app.use(express.static(resolvedStaticDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/') || req.path.startsWith('/socket.io/')) {
        next();
        return;
      }
      res.sendFile(path.join(resolvedStaticDir, 'index.html'));
    });
  }

  return {
    app,
    httpServer,
    io,
    start(port = config.webPort, host = config.webHost): Promise<number> {
      return new Promise((resolve) => {
        httpServer.listen(port, host, () => {
          const addr = httpServer.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : port;
          console.log(`[Web] 網頁控制台已啟動：http://${host === '0.0.0.0' ? 'localhost' : host}:${actualPort}`);
          resolve(actualPort);
        });
      });
    },
    stop(): Promise<void> {
      players.off('stateUpdate', onState);
      players.off('tick', onTick);
      actionLogs.off('log', onLog);
      return new Promise((resolve) => {
        io.close();
        httpServer.close(() => resolve());
      });
    },
  };
}
