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
import { signGuildSessionToken, signMagicAccessToken } from '../src/web/auth.js';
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
      listGuildSummaries: () => [
        {
          id: 'guild-1',
          name: 'Guild One',
          iconUrl: null,
          memberCount: 10,
          status: 'idle',
          voiceChannelId: null,
          voiceChannelName: null,
          currentTrackTitle: null,
          queueLength: 0,
          textChannels: [],
          voiceChannels: [],
          roles: [],
        },
        {
          id: 'guild-2',
          name: 'Guild Two',
          iconUrl: null,
          memberCount: 20,
          status: 'idle',
          voiceChannelId: null,
          voiceChannelName: null,
          currentTrackTitle: null,
          queueLength: 0,
          textChannels: [],
          voiceChannels: [],
          roles: [],
        },
      ],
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

    const playlistApi = `${baseUrl}/api/guilds/guild-1/default-playlist`;
    const playlistHeaders = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer test-bearer-token-123456',
    };
    const postPlaylist = (path: string, body: object) => fetch(playlistApi + path, {
      method: 'POST', headers: playlistHeaders, body: JSON.stringify(body),
    });
    const created = await postPlaylist('/manage', { action: 'create', name: 'B' });
    assert.equal(created.status, 200);
    const { playlistId, playlists, state } = await created.json();
    assert.equal(playlists.length, 2);
    assert.notEqual(playlistId, state.activeDefaultPlaylistId);
    const scoped = '?playlistId=' + playlistId;
    const addOther = await postPlaylist('/tracks' + scoped, {
      tracks: [{ trackKey: 'yt_api_1', title: 'B1', author: 'Author', url: 'https://example.com/b1', durationSec: 120 },
        { trackKey: 'yt_api_2', title: 'B2', author: 'Author', url: 'https://example.com/b2', durationSec: 120 }],
    });
    assert.equal((await addOther.json()).addedCount, 2);
    const movedOther = await postPlaylist('/move' + scoped, { from: 0, to: 1 });
    assert.equal((await movedOther.json()).tracks[0].title, 'B2');
    const removedOther = await postPlaylist('/remove' + scoped, { indices: [0] });
    assert.equal((await removedOther.json()).tracks[0].title, 'B1');
    const renamed = await postPlaylist('/manage', { action: 'rename', playlistId, name: '新歌單' });
    assert.equal((await renamed.json()).playlists[1].name, '新歌單');
    assert.equal((await postPlaylist('/play' + scoped, {})).status, 409);
    const activated = await postPlaylist('/manage', { action: 'activate', playlistId });
    assert.equal((await activated.json()).state.activeDefaultPlaylistName, '新歌單');
    const legacyRead = await fetch(playlistApi, { headers: playlistHeaders });
    assert.equal((await legacyRead.json()).tracks[0].title, 'B1');
    assert.equal((await postPlaylist('/manage', { action: 'delete', playlistId })).status, 400);
    const foreignId = db.activeDefaultPlaylistId('guild-2');
    assert.equal((await postPlaylist('/clear?playlistId=' + foreignId, {})).status, 404);
    assert.equal((await postPlaylist('/manage', { action: 'activate', playlistId: foreignId })).status, 400);
    await postPlaylist('/manage', { action: 'activate', playlistId: state.activeDefaultPlaylistId });
    assert.equal((await (await postPlaylist('/clear' + scoped, {})).json()).removedCount, 1);
    assert.equal((await postPlaylist('/manage', { action: 'delete', playlistId })).status, 200);
    assert.equal((await postPlaylist('/clear' + scoped, {})).status, 404);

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

    // 9. Guild & Global web access settings validation and persistence
    const putWebSettings = await fetch(`${baseUrl}/api/guilds/guild-1/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        webAccessRoleId: 'role-web-1',
        webAccessTtlMin: 45,
      }),
    });
    assert.equal(putWebSettings.status, 200);
    const webGuildData = (await putWebSettings.json()) as Record<string, unknown>;
    assert.equal(webGuildData.webAccessRoleId, 'role-web-1');
    assert.equal(webGuildData.webAccessTtlMin, 45);

    const badPublicUrl = await fetch(`${baseUrl}/api/global/settings`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-bearer-token-123456',
      },
      body: JSON.stringify({ webPublicUrl: 'not-a-valid-url' }),
    });
    assert.equal(badPublicUrl.status, 400);

    const okPublicUrl = await fetch(`${baseUrl}/api/global/settings`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-bearer-token-123456',
      },
      body: JSON.stringify({ webPublicUrl: 'https://muse.example.com/' }),
    });
    assert.equal(okPublicUrl.status, 200);
    assert.equal(((await okPublicUrl.json()) as Record<string, unknown>).webPublicUrl, 'https://muse.example.com');

    // 10. Magic link redemption sets guild-scoped temporary cookie and enforces strict guild isolation
    const expiredMagic = signMagicAccessToken(config.webSessionSecret, {
      guildId: 'guild-1',
      userId: 'discord-u1',
      username: 'Alice',
      expiresAt: Date.now() - 1000,
    });
    const expiredRes = await fetch(`${baseUrl}/api/auth/magic?token=${encodeURIComponent(expiredMagic)}`, {
      redirect: 'manual',
    });
    assert.equal(expiredRes.status, 302);
    assert.equal(expiredRes.headers.get('location'), '/?authError=expired');
    assert.equal(expiredRes.headers.get('set-cookie'), null);

    const validMagic = signMagicAccessToken(config.webSessionSecret, {
      guildId: 'guild-1',
      userId: 'discord-u1',
      username: 'Alice',
      expiresAt: Date.now() + 30 * 60_000,
    });
    const magicRes = await fetch(`${baseUrl}/api/auth/magic?token=${encodeURIComponent(validMagic)}`, {
      redirect: 'manual',
    });
    assert.equal(magicRes.status, 302);
    assert.equal(magicRes.headers.get('location'), '/');
    assert.equal(magicRes.headers.get('cache-control'), 'no-store');
    const tempSetCookie = magicRes.headers.get('set-cookie');
    assert.ok(tempSetCookie && tempSetCookie.includes('muse_session='));
    const tempCookieHeader = tempSetCookie.split(';')[0];

    // /api/auth/me exposes guild-scoped session info
    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: tempCookieHeader },
    });
    assert.equal(meRes.status, 200);
    const meBody = (await meRes.json()) as Record<string, unknown>;
    assert.equal(meBody.authenticated, true);
    assert.equal(meBody.scope, 'guild');
    assert.equal(meBody.guildId, 'guild-1');
    assert.equal(meBody.actorId, 'discord-u1');
    assert.equal(meBody.actorName, 'Alice');
    assert.equal(typeof meBody.expiresAt, 'number');

    // /api/guilds returns ONLY guild-1; /api/bot hides apiTokenHint
    const scopedGuildsRes = await fetch(`${baseUrl}/api/guilds`, {
      headers: { Cookie: tempCookieHeader },
    });
    assert.equal(scopedGuildsRes.status, 200);
    const scopedGuilds = ((await scopedGuildsRes.json()) as { guilds: Array<{ id: string }> }).guilds;
    assert.deepEqual(scopedGuilds.map((g) => g.id), ['guild-1']);

    const scopedBotRes = await fetch(`${baseUrl}/api/bot`, {
      headers: { Cookie: tempCookieHeader },
    });
    assert.equal(scopedBotRes.status, 200);
    assert.equal(((await scopedBotRes.json()) as Record<string, unknown>).apiTokenHint, null);

    // Scoped session CAN update own guild settings & attributes action log to Discord user
    const scopedOwnPut = await fetch(`${baseUrl}/api/guilds/guild-1/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: tempCookieHeader },
      body: JSON.stringify({ autoResumeOnRejoin: false }),
    });
    assert.equal(scopedOwnPut.status, 200);
    const scopedLogs = db.listActionLogs('guild-1', { limit: 10 });
    assert.ok(
      scopedLogs.some(
        (l) => l.action === '更新伺服器設定' && l.actorId === 'discord-u1' && l.actorName === 'Alice',
      ),
    );
    assert.ok(
      scopedLogs.some(
        (l) => l.action === '限時連結登入網頁後台' && l.actorId === 'discord-u1' && l.actorName === 'Alice',
      ),
    );

    // Scoped session CANNOT access another guild, global settings, or cache
    const otherGuildRes = await fetch(`${baseUrl}/api/guilds/guild-2/settings`, {
      headers: { Cookie: tempCookieHeader },
    });
    assert.equal(otherGuildRes.status, 403);

    const globalForbidden = await fetch(`${baseUrl}/api/global/settings`, {
      headers: { Cookie: tempCookieHeader },
    });
    assert.equal(globalForbidden.status, 403);

    const cacheForbidden = await fetch(`${baseUrl}/api/cache`, {
      headers: { Cookie: tempCookieHeader },
    });
    assert.equal(cacheForbidden.status, 403);

    // Expired guild session cookie is rejected with 401
    const expiredSessionCookie = signGuildSessionToken(config.webSessionSecret, {
      guildId: 'guild-1',
      userId: 'discord-u1',
      username: 'Alice',
      expiresAt: Date.now() - 1000,
    });
    const expiredSessionRes = await fetch(`${baseUrl}/api/guilds/guild-1/settings`, {
      headers: { Cookie: `muse_session=${expiredSessionCookie}` },
    });
    assert.equal(expiredSessionRes.status, 401);
  } finally {
    players.shutdownAll();
    await web.stop();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
