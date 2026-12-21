import { BinaryManager } from './audio/binaryManager.js';
import { CacheManager } from './audio/cacheManager.js';
import { GoLibrespotManager } from './audio/goLibrespotManager.js';
import { PlayerManager } from './audio/playerManager.js';
import { SpotifyService } from './audio/spotify.js';
import { SpotifyCacheService } from './audio/spotifyCache.js';
import { SpotifyPlaybackCoordinator } from './audio/spotifyPlayback.js';
import { YtDlpService } from './audio/ytdlp.js';
import { loadConfig } from './config.js';
import { AppDatabase } from './db/repositories.js';
import { DiscordBot } from './discord/bot.js';
import { ControlPanelManager } from './discord/panelManager.js';
import { PresenceManager } from './discord/presenceManager.js';
import { ActionLogService } from './services/actionLogService.js';
import { createWebServer } from './web/server.js';

async function main(): Promise<void> {
  const config = loadConfig();

  if (config.webAdminPassword === 'changeme123') {
    console.warn('[Security] 目前使用預設 WEB_ADMIN_PASSWORD (changeme123)，正式部署請務必修改！');
  }

  const db = new AppDatabase(config.dbPath, {
    cacheMaxSizeMb: config.defaultCacheMaxSizeMb,
    precacheConcurrency: config.defaultPrecacheConcurrency,
    emptyChannelTimeoutSec: config.defaultEmptyTimeoutSec,
    ytdlpCookiesPath: config.ytdlpCookiesPath,
    webPublicUrl: config.webPublicUrl,
    spotifyCacheEnabled: config.defaultSpotifyCacheEnabled,
    spotifyCacheMaxSizeMb: config.defaultSpotifyCacheMaxSizeMb,
  });

  const binaries = new BinaryManager(
    config.binDir,
    config.ytdlpPath,
    config.ffmpegPath,
    config.goLibrespotPath,
  );
  try {
    const ffmpegBin = binaries.resolveFfmpeg();
    console.log(`[Audio] FFmpeg 就緒：${ffmpegBin}`);
  } catch (err) {
    console.warn(`[Audio] ${(err as Error).message}`);
  }

  const spotifyManager = new GoLibrespotManager(db, binaries, {
    enabled: config.spotifyEnabled,
    spotifyDir: config.spotifyDir,
    spotifyCacheDir: config.spotifyCacheDir,
    deviceName: config.spotifyDeviceName,
    bitrate: config.spotifyBitrate,
    daemonPort: config.spotifyDaemonPort,
    authMode: config.spotifyAuthMode,
  });
  const spotifyCache = new SpotifyCacheService(db, config.spotifyCacheDir);
  const spotifyService = new SpotifyService({
    client: spotifyManager.client,
    isClientReady: () => spotifyManager.isReady(),
  });

  let playersRef: PlayerManager | null = null;
  const spotifyPlayback = SpotifyPlaybackCoordinator.fromManager(
    db,
    spotifyManager,
    () => playersRef?.findAutoAttachSpotifyGuildId() ?? null,
  );

  const ytdlp = new YtDlpService(
    binaries,
    () => db.getGlobalSettings().ytdlpCookiesPath,
    spotifyService,
  );
  const cache = new CacheManager(db, config.cacheDir, ytdlp, binaries);
  const players = new PlayerManager(db, cache, ytdlp, binaries, spotifyPlayback);
  playersRef = players;
  players.on('stateUpdate', (snap) => {
    if (snap.currentTrack && snap.currentTrack.source.toLowerCase() === 'spotify') {
      spotifyCache.observePlayingTrack(snap.currentTrack);
    }
  });
  const actionLogs = new ActionLogService(db);
  const panelManager = new ControlPanelManager(db, players);
  const presenceManager = new PresenceManager(db, players);

  const bot = new DiscordBot(
    config,
    db,
    players,
    cache,
    ytdlp,
    actionLogs,
    panelManager,
    presenceManager,
    spotifyManager,
    spotifyCache,
  );

  const web = createWebServer({
    config,
    db,
    players,
    cache,
    ytdlp,
    actionLogs,
    panelManager,
    presenceManager,
    bot,
    spotifyManager,
    spotifyCache,
  });

  // Start go-librespot in background so web/bot come online immediately even while awaiting device_auth
  void spotifyManager.start();

  await web.start();
  await bot.start();

  // Exact marker line used by Calagopus / Pterodactyl egg startup detection
  console.log('Discord Muse is ready');

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[System] 收到 ${signal}，正在優雅關閉 Discord Muse...`);
    try {
      players.shutdownAll();
      spotifyPlayback.dispose();
      spotifyCache.dispose();
      await spotifyManager.stop();
      await web.stop();
      await bot.stop();
      db.close();
    } catch (err) {
      console.error('[System] 關閉過程發生錯誤:', err);
    }
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[Fatal] 啟動失敗:', err);
  process.exit(1);
});
