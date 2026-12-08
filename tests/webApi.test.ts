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
        ephemeralAutoDeleteEnabled: true,
        ephemeralDeleteSec: 2,
        voiceStatusEnabled: true,
        controlPanelRemoveReactions: false,
        requireSameVoiceChannel: true,
        defaultPlaylistEnabled: true,
        defaultPlaylistMode: 'sequential',
        defaultPlaylistInterruptOnRequest: false,
        pauseFadeEnabled: true,
        pauseFadeSec: 1.2,
        trackFadeEnabled: true,
        trackFadeMode: 'crossfade',
        trackFadeSec: 4.5,
      }),
    });
    assert.equal(putGuild.status, 200);
    const guildSettings = (await putGuild.json()) as Record<string, unknown>;
    assert.equal(guildSettings.normalizeVolume, true);
    assert.equal(guildSettings.normalizeTargetLufs, -12);
    assert.equal(guildSettings.emptyChannelTimeoutSec, 90);
    assert.equal(guildSettings.actionReplyMode, 'channel_autodelete');
    assert.equal(guildSettings.ephemeralAutoDeleteEnabled, true);
    assert.equal(guildSettings.ephemeralDeleteSec, 2);
    assert.equal(guildSettings.actionReplyDeleteSec, 10);
    assert.equal(guildSettings.controlPanelRemoveReactions, false);
    assert.equal(guildSettings.requireSameVoiceChannel, true);
    assert.equal(guildSettings.defaultPlaylistEnabled, true);
    assert.equal(guildSettings.defaultPlaylistMode, 'sequential');
    assert.equal(guildSettings.defaultPlaylistInterruptOnRequest, false);
    assert.equal(guildSettings.pauseFadeEnabled, true);
    assert.equal(guildSettings.pauseFadeSec, 1.2);
    assert.equal(guildSettings.trackFadeEnabled, true);
    assert.equal(guildSettings.trackFadeMode, 'crossfade');
    assert.equal(guildSettings.trackFadeSec, 4.5);

    // 5b. Reject out-of-range fade settings
    const badFade = await fetch(`${baseUrl}/api/guilds/guild-1/settings`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: setCookie.split(';')[0],
      },
      body: JSON.stringify({
        pauseFadeSec: 20,
        trackFadeSec: 0.1,
      }),
    });
    assert.equal(badFade.status, 400);

    const settingsUrl = `${baseUrl}/api/guilds/guild-1/settings`;
    const headers = { 'Content-Type': 'application/json', Cookie: setCookie.split(';')[0] };
    for (const ephemeralDeleteSec of [1, 301, 2.5]) {
      const response = await fetch(settingsUrl, {
        method: 'PUT', headers, body: JSON.stringify({ ephemeralDeleteSec }),
      });
      assert.equal(response.status, 400);
    }
    for (const patch of [{ ephemeralDeleteSec: 300 }, { ephemeralAutoDeleteEnabled: false }]) {
      const response = await fetch(settingsUrl, { method: 'PUT', headers, body: JSON.stringify(patch) });
      assert.equal(response.status, 200);
    }
    const saved = await (await fetch(settingsUrl, { headers })).json();
    assert.equal(saved.ephemeralAutoDeleteEnabled, false);
    assert.equal(saved.ephemeralDeleteSec, 300);
    const other = db.getGuildSettings('guild-2');
    assert.equal(other.ephemeralAutoDeleteEnabled, false);
    assert.equal(other.ephemeralDeleteSec, 10);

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

    // 7. Default playlist REST endpoints (add, get, move, remove, clear)
    const addDef = await fetch(`${baseUrl}/api/guilds/guild-1/default-playlist/tracks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-bearer-token-123456',
      },
      body: JSON.stringify({
        tracks: [
          {
            trackKey: 'yt_api_1',
            title: 'API Default 1',
            author: 'Author 1',
            url: 'https://www.youtube.com/watch?v=api1',
            durationSec: 120,
          },
          {
            trackKey: 'yt_api_2',
            title: 'API Default 2',
            author: 'Author 2',
            url: 'https://www.youtube.com/watch?v=api2',
            durationSec: 180,
          },
        ],
      }),
    });
    assert.equal(addDef.status, 200);
    const addDefBody = (await addDef.json()) as {
      addedCount: number;
      tracks: Array<{ id: string; trackKey: string }>;
    };
    assert.equal(addDefBody.addedCount, 2);
    assert.equal(addDefBody.tracks.length, 2);

    const moveDef = await fetch(`${baseUrl}/api/guilds/guild-1/default-playlist/move`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-bearer-token-123456',
      },
      body: JSON.stringify({ from: 1, to: 0 }),
    });
    assert.equal(moveDef.status, 200);
    const moveDefBody = (await moveDef.json()) as { tracks: Array<{ trackKey: string; id: string }> };
    assert.deepEqual(
      moveDefBody.tracks.map((t) => t.trackKey),
      ['yt_api_2', 'yt_api_1'],
    );

    const removeDef = await fetch(`${baseUrl}/api/guilds/guild-1/default-playlist/remove`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-bearer-token-123456',
      },
      body: JSON.stringify({ ids: [moveDefBody.tracks[0].id] }),
    });
    assert.equal(removeDef.status, 200);
    const removeDefBody = (await removeDef.json()) as { removedCount: number; tracks: unknown[] };
    assert.equal(removeDefBody.removedCount, 1);
    assert.equal(removeDefBody.tracks.length, 1);

    const clearDef = await fetch(`${baseUrl}/api/guilds/guild-1/default-playlist/clear`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-bearer-token-123456' },
    });
    assert.equal(clearDef.status, 200);
    const clearDefBody = (await clearDef.json()) as { removedCount: number; tracks: unknown[] };
    assert.equal(clearDefBody.removedCount, 1);
    assert.equal(clearDefBody.tracks.length, 0);

    // 8. Action log was automatically recorded for the guild settings update
    const logsRes = await fetch(`${baseUrl}/api/guilds/guild-1/logs`, {
      headers: { Authorization: 'Bearer test-bearer-token-123456' },
    });
    assert.equal(logsRes.status, 200);
    const logsBody = (await logsRes.json()) as { logs: Array<{ action: string }> };
    assert.ok(logsBody.logs.some((l) => l.action === '更新伺服器設定'));
    assert.ok(logsBody.logs.some((l) => l.action === '新增預設播放清單曲目'));
  } finally {
    players.shutdownAll();
    await web.stop();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
