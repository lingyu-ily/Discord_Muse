import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BinaryManager } from '../src/audio/binaryManager.js';
import { CacheManager } from '../src/audio/cacheManager.js';
import { PlayerManager } from '../src/audio/playerManager.js';
import { YtDlpService } from '../src/audio/ytdlp.js';
import { loadConfig } from '../src/config.js';
import { AppDatabase } from '../src/db/repositories.js';
import { ControlPanelManager } from '../src/discord/panelManager.js';
import { PresenceManager } from '../src/discord/presenceManager.js';
import { ActionLogService } from '../src/services/actionLogService.js';
import { createWebServer } from '../src/web/server.js';

test('Web API enforces auth and supports settings, normalization, RPC, and logs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-muse-web-test-'));
  const config = loadConfig({
    DATA_DIR: root,
    WEB_ADMIN_PASSWORD: 'super-secret-password',
    WEB_API_TOKEN: 'test-bearer-token-123456',
    WEB_PORT: '3000',
  });

  const db = new AppDatabase(config.dbPath);
  const binaries = new BinaryManager(config.binDir);
  const ytdlp = new YtDlpService(binaries, () => '');
  const cache = new CacheManager(db, config.cacheDir, ytdlp, null);
  const players = new PlayerManager(db, cache, ytdlp, binaries);
  const actionLogs = new ActionLogService(db);
  const panelManager = new ControlPanelManager(db, players);
  const presenceManager = new PresenceManager(db, players);

  const web = createWebServer({
    config,
    db,
    players,
    cache,
    ytdlp,
    actionLogs,
    panelManager,
    presenceManager,
    bot: {
      isReady: () => true,
      listGuildSummaries: () => [],
      joinVoiceChannelById: async () => ({ channelName: 'Music' }),
    },
  });

  const port = await web.start(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health endpoint is public
    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal(health.status, 200);

    // 2. Protected route rejects unauthenticated access
    const unauth = await fetch(`${baseUrl}/api/global/settings`);
    assert.equal(unauth.status, 401);

    // 3. Login with wrong password fails
    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    assert.equal(badLogin.status, 401);

    // 4. Login with valid password returns HttpOnly cookie
    const goodLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'super-secret-password' }),
    });
    assert.equal(goodLogin.status, 200);
    const setCookie = goodLogin.headers.get('set-cookie');
    assert.ok(setCookie && setCookie.includes('muse_session='));

    // 5. Update guild settings including EBU R128 normalization using session cookie
    const putGuild = await fetch(`${baseUrl}/api/guilds/guild-1/settings`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: setCookie.split(';')[0],
      },
      body: JSON.stringify({
        normalizeVolume: true,
        normalizeTargetLufs: -12,
        emptyChannelTimeoutSec: 90,
        actionReplyMode: 'channel_autodelete',
        voiceStatusEnabled: true,
        controlPanelRemoveReactions: false,
      }),
    });
    assert.equal(putGuild.status, 200);
    const guildSettings = (await putGuild.json()) as Record<string, unknown>;
    assert.equal(guildSettings.normalizeVolume, true);
    assert.equal(guildSettings.normalizeTargetLufs, -12);
    assert.equal(guildSettings.emptyChannelTimeoutSec, 90);
    assert.equal(guildSettings.actionReplyMode, 'channel_autodelete');
    assert.equal(guildSettings.controlPanelRemoveReactions, false);

    // 6. Bearer token also authorizes global RPC settings update
    const putGlobal = await fetch(`${baseUrl}/api/global/settings`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-bearer-token-123456',
      },
      body: JSON.stringify({
        rpcPresenceEnabled: false,
        cacheMaxSizeMb: 4096,
      }),
    });
    assert.equal(putGlobal.status, 200);
    const globalData = (await putGlobal.json()) as Record<string, unknown>;
    assert.equal(globalData.rpcPresenceEnabled, false);
    assert.equal(globalData.cacheMaxSizeMb, 4096);

    // 7. Action log was automatically recorded for the guild settings update
    const logsRes = await fetch(`${baseUrl}/api/guilds/guild-1/logs`, {
      headers: { Authorization: 'Bearer test-bearer-token-123456' },
    });
    assert.equal(logsRes.status, 200);
    const logsBody = (await logsRes.json()) as { logs: Array<{ action: string }> };
    assert.ok(logsBody.logs.some((l) => l.action === '更新伺服器設定'));
  } finally {
    players.shutdownAll();
    await web.stop();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
