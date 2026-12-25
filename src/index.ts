import { BinaryManager } from './audio/binaryManager.js';
import { CacheManager } from './audio/cacheManager.js';
import { PlayerManager } from './audio/playerManager.js';
import { SpotifyService } from './audio/spotify.js';
import { SpotifyAudioEngine } from './audio/spotifyAudioEngine.js';
import { YtDlpService } from './audio/ytdlp.js';
import { loadConfig } from './config.js';
import { AppDatabase } from './db/repositories.js';
import { DiscordBot } from './discord/bot.js';
import { ControlPanelManager } from './discord/panelManager.js';
import { PresenceManager } from './discord/presenceManager.js';
import { FluxerBot } from './fluxer/bot.js';
import { FluxerControlPanelManager } from './fluxer/panelManager.js';
import { FluxerPresenceManager } from './fluxer/presenceManager.js';
import { BotRegistry } from './platform/botRegistry.js';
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

  const binaries = new BinaryManager(config.binDir, config.ytdlpPath, config.ffmpegPath);
  try {
    const ffmpegBin = binaries.resolveFfmpeg();
    console.log(`[Audio] FFmpeg 就緒：${ffmpegBin}`);
  } catch (err) {
    console.warn(`[Audio] ${(err as Error).message}`);
  }

  const spotifyEngine = new SpotifyAudioEngine({
    enabled: config.spotifyEnabled,
    spotifyDir: config.spotifyDir,
    bitrate: config.spotifyBitrate,
    clientId: config.spotifyClientId,
  });
  const spotifyService = new SpotifyService({
    client: spotifyEngine,
    isClientReady: () => spotifyEngine.isReady(),
  });

  const ytdlp = new YtDlpService(
    binaries,
    () => db.getGlobalSettings().ytdlpCookiesPath,
    spotifyService,
  );
  const cache = new CacheManager(db, config.cacheDir, ytdlp, binaries, {
    cacheDir: config.spotifyCacheDir,
    downloader: spotifyEngine,
  });
  spotifyEngine.setQueueCountsProvider(() => cache.getSpotifyQueueCounts());

  const players = new PlayerManager(db, cache, ytdlp, binaries);
  const actionLogs = new ActionLogService(db);

  const discordPanelManager = new ControlPanelManager(db, players);
  const discordPresenceManager = new PresenceManager(db, players);
  const discordBot = new DiscordBot(
    config,
    db,
    players,
    cache,
    ytdlp,
    actionLogs,
    discordPanelManager,
    discordPresenceManager,
    spotifyEngine,
  );

  const fluxerPanelManager = new FluxerControlPanelManager(db, players);
  const fluxerPresenceManager = new FluxerPresenceManager(db, players);
  const fluxerBot = new FluxerBot(
    config,
    db,
    players,
    cache,
    ytdlp,
    binaries,
    actionLogs,
    fluxerPanelManager,
    fluxerPresenceManager,
  );

  const botRegistry = new BotRegistry();
  botRegistry.register(discordBot.asPlatformAdapter());
  botRegistry.register(fluxerBot.asPlatformAdapter());

  actionLogs.setChannelLogSender((guildId, channelId, entry) =>
    botRegistry.sendLogMessage(guildId, channelId, entry),
  );

  const web = createWebServer({
    config,
    db,
    players,
    cache,
    ytdlp,
    actionLogs,
    panelManager: discordPanelManager,
    presenceManager: discordPresenceManager,
    bot: discordBot,
    botRegistry,
    spotifyEngine,
  });

  // Start Spotify native download engine in background so web/bots come online immediately even while awaiting OAuth
  void spotifyEngine.start();

  await web.start();
  await botRegistry.startAll();

  // Exact marker line used by Calagopus / Pterodactyl egg startup detection
  console.log('Discord Muse is ready');

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[System] 收到 ${signal}，正在優雅關閉 Discord Muse...`);
    try {
      players.shutdownAll();
      await spotifyEngine.stop();
      await web.stop();
      await botRegistry.stopAll();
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
