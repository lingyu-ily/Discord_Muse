import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ComponentType, MessageFlags } from 'discord.js';
import { BinaryManager } from '../src/audio/binaryManager.js';
import { CacheManager } from '../src/audio/cacheManager.js';
import { PlayerManager } from '../src/audio/playerManager.js';
import { YtDlpService } from '../src/audio/ytdlp.js';
import { AppDatabase } from '../src/db/repositories.js';
import {
  PlaylistPickerStore,
  buildPlaylistPickerPayload,
} from '../src/discord/interactions/playlistPicker.js';
import { buildEphemeralQueueManagerPayload } from '../src/discord/interactions/queueManager.js';
import { buildEphemeralSettingsPayload } from '../src/discord/interactions/settingsPanel.js';
import { renderPlayerPanel } from '../src/discord/panelRenderer.js';
import {
  V2_COLORS,
  buildV2NoticePayload,
  formatMarkdownLink,
  formatTrackLink,
  toEphemeralV2,
  type V2EphemeralPayload,
  type V2MessagePayload,
} from '../src/discord/v2Components.js';
import {
  buildActionLogPayload,
  buildCacheStatusPayload,
  buildDefaultPlaylistViewPayload,
  buildQueueViewPayload,
  buildSearchPickerPayload,
  buildSettingsViewPayload,
} from '../src/discord/views.js';
import type { Track } from '../src/types/music.js';

interface SerializedComponent {
  type?: number;
  custom_id?: string;
  content?: string;
  media?: { url?: string };
  accessory?: SerializedComponent;
  components?: SerializedComponent[];
  accent_color?: number;
}

function assertValidV2Payload(
  payload: V2MessagePayload | V2EphemeralPayload,
  options: { expectEphemeral?: boolean } = {},
) {
  assert.ok(!('embeds' in payload), 'Components V2 payload must not contain embeds');
  assert.ok(!('content' in payload), 'Components V2 payload must not contain top-level content');

  const flags = payload.flags;
  if (Array.isArray(flags)) {
    assert.ok(flags.includes(MessageFlags.IsComponentsV2), 'Payload flags must include IsComponentsV2');
    if (options.expectEphemeral) {
      assert.ok(flags.includes(MessageFlags.Ephemeral), 'Ephemeral V2 payload must include Ephemeral flag');
    }
  } else {
    assert.equal(flags, MessageFlags.IsComponentsV2, 'Payload flags must be IsComponentsV2');
    assert.ok(!options.expectEphemeral, 'Expected Ephemeral flag in payload');
  }

  assert.ok(payload.components.length > 0, 'Payload must include at least one V2 container');

  const seenIds = new Set<string>();
  const texts: string[] = [];
  let totalComponents = 0;
  let hasSection = false;
  let hasThumbnail = false;

  const visit = (node: SerializedComponent) => {
    totalComponents++;

    if (node.custom_id) {
      assert.ok(!seenIds.has(node.custom_id), `Duplicate custom_id detected: ${node.custom_id}`);
      seenIds.add(node.custom_id);
    }

    if (node.type === ComponentType.TextDisplay) {
      assert.equal(typeof node.content, 'string', 'TextDisplay must have string content');
      assert.ok((node.content?.length ?? 0) > 0, 'TextDisplay content must not be empty');
      texts.push(node.content!);
    }

    if (node.type === ComponentType.Section) {
      hasSection = true;
      assert.ok(node.accessory, 'Section component must have an accessory');
      visit(node.accessory);
    }

    if (node.type === ComponentType.Thumbnail) {
      hasThumbnail = true;
      assert.ok(
        node.media?.url?.startsWith('http://') || node.media?.url?.startsWith('https://'),
        `Thumbnail must have valid http(s) URL, got: ${node.media?.url}`,
      );
    }

    for (const child of node.components ?? []) {
      visit(child);
    }
  };

  for (const root of payload.components) {
    visit(root.toJSON() as SerializedComponent);
  }

  const allText = texts.join('\n');
  assert.ok(totalComponents <= 40, `V2 component count exceeded 40 (got ${totalComponents})`);
  assert.ok(allText.length <= 4000, `V2 cumulative text length exceeded 4000 (got ${allText.length})`);

  return {
    totalComponents,
    totalTextLength: allText.length,
    customIds: seenIds,
    hasSection,
    hasThumbnail,
    allText,
  };
}

function makeTrack(i: number, thumbnail: string | null = null): Track {
  return {
    id: `track-id-${i}`,
    trackKey: `yt_vid${i}`,
    title: `Song #${i}`,
    author: 'Artist',
    url: `https://www.youtube.com/watch?v=vid${i}`,
    durationSec: 180,
    thumbnail,
    source: 'youtube',
    requesterId: 'u1',
    requesterName: 'Tester',
    addedAt: Date.now(),
    cacheState: 'cached',
    cacheProgress: 100,
  };
}

test('song links remove whole emoji sequences before truncating and escaping the label', () => {
  const url = 'https://example.com/🎵?song=123&list=abc';
  const cases = [
    ['🌙 夜曲 🎵', '夜曲'],
    ['A👩🏽‍🎤B👍🏻C', 'ABC'],
    ['🇹🇼Track #1️⃣2 ❤️', 'Track #2'],
    ['🎶 👨‍👩‍👧‍👦', '未命名曲目'],
    ['第42首 #5 *', '第42首 #5 *'],
    ['夜曲🌙 [Live]', '夜曲 \\[Live\\]'],
  ];
  for (const [title, label] of cases) {
    assert.equal(formatTrackLink(title, url, 9), `[${label}](<${url}>)`);
  }
});

test('Discord Components V2 payloads adhere to Discord API limits and unique custom_ids', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-muse-ui-test-'));
  const db = new AppDatabase(path.join(root, 'test.sqlite'));
  db.updateGlobalSettings({ cacheEnabled: false });
  const binaries = new BinaryManager(path.join(root, 'bin'));
  const ytdlp = new YtDlpService(binaries, () => '');
  const cache = new CacheManager(db, path.join(root, 'cache'), ytdlp, null);
  const players = new PlayerManager(db, cache, ytdlp, binaries);

  try {
    const guildId = 'g-ui-test';
    const settings = db.getGuildSettings(guildId);
    const globalSettings = db.getGlobalSettings();
    const player = players.getOrCreate(guildId);

    for (const maxLen of [48, 55]) {
      const beforeBracket = '歌'.repeat(maxLen - 3);
      const beforeLive = '歌'.repeat(maxLen - 6);
      const nested = '歌'.repeat(maxLen - 9);
      const cases = [
        { title: beforeBracket + ' 👩🏽‍🎤[Live]', label: beforeBracket + '…' },
        { title: beforeLive + ' [Live]', label: beforeLive + ' Liv…' },
        { title: beforeLive + '[Live]', label: beforeLive + '\\[Live\\]' },
        { title: nested + ' [a[b]cd]ef', label: nested + ' a\\[b\\]cd…' },
        { title: 'Mix\\[Live]\\', label: String.raw`Mix\\\[Live\]` + '\\\\' },
      ];
      const queue = cases.map(({ title }, i) => ({ ...makeTrack(i), title }));
      const snapshot = { ...player.getSnapshot(), queue };
      const payload = maxLen === 48 ? renderPlayerPanel(snapshot, settings) : buildQueueViewPayload(snapshot);
      const lines = assertValidV2Payload(payload).allText.split('\n');
      for (const [i, { label }] of cases.entries()) {
        const icon = maxLen === 48 ? '🎵' : '💾';
        const expected = `\`${i + 1}.\` ${icon} [${label}](<${queue[i].url}>) \`[03:00]\``;
        assert.ok(lines.includes(expected), `Missing queue row at title limit ${maxLen}: ${expected}`);
      }
    }

    // 1. Idle & disconnected control panel (no thumbnail -> no Section, shows join button)
    const idlePanel = renderPlayerPanel(player.getSnapshot(), settings, { isControlChannel: true });
    const idleCheck = assertValidV2Payload(idlePanel);
    assert.equal(idleCheck.hasSection, false, 'Idle panel should not create an empty Section');
    assert.equal(idleCheck.hasThumbnail, false);
    assert.ok(!idleCheck.allText.includes('\u200B'), 'V2 panel should use SeparatorBuilder instead of \\u200B hacks');
    assert.ok(idleCheck.allText.includes('未連線語音頻道'), 'Disconnected idle panel should display voice status');
    assert.equal(idleCheck.customIds.size, 11, 'Disconnected control panel should expose join button plus 10 player buttons');
    assert.equal(idleCheck.customIds.has('player:join'), true, 'Disconnected control panel should include player:join button');
    assert.equal(idleCheck.customIds.has('player:settings'), true, 'Control panel should include player:settings button');
    assert.equal(idleCheck.customIds.has('player:shuffle'), false, 'Control panel should replace player:shuffle with player:settings');

    // 1b. Connected idle panel exposes join only while there are no listeners.
    const emptyConnected = {
      ...player.getSnapshot(), voiceChannelId: 'vc1', voiceChannelName: 'Music', humanCount: 0,
    };
    const emptyPanel = renderPlayerPanel(emptyConnected, settings, { isControlChannel: true });
    assert.ok(assertValidV2Payload(emptyPanel).customIds.has('player:join'));
    const connectedIdlePanel = renderPlayerPanel(
      { ...emptyConnected, humanCount: 1 },
      settings,
      { isControlChannel: true },
    );
    const connectedIdleCheck = assertValidV2Payload(connectedIdlePanel);
    assert.equal(connectedIdleCheck.customIds.size, 10, 'Connected idle control panel should expose 10 player buttons');
    assert.equal(connectedIdleCheck.customIds.has('player:join'), false, 'Connected idle control panel should hide player:join button');
    assert.ok(connectedIdleCheck.allText.includes('Music'));

    // 2. Paused in an empty channel with a thumbnail and active countdown
    const playingWithThumb = renderPlayerPanel(
      {
        ...player.getSnapshot(),
        status: 'paused',
        pausedByEmptyChannel: true,
        voiceChannelId: 'vc1',
        voiceChannelName: 'Music',
        currentTrack: makeTrack(0, 'https://i.ytimg.com/vi/vid0/hqdefault.jpg'),
        positionSec: 45,
        durationSec: 180,
        emptyLeaveAt: Date.now() + 60_000,
      },
      settings,
      { isControlChannel: true },
    );
    const thumbCheck = assertValidV2Payload(playingWithThumb);
    assert.equal(thumbCheck.hasSection, true, 'Playing panel with thumbnail should render a Section');
    assert.equal(thumbCheck.hasThumbnail, true, 'Playing panel with thumbnail should attach Thumbnail accessory');
    assert.equal(thumbCheck.customIds.size, 11);
    assert.ok(thumbCheck.customIds.has('player:join'));

    // 3. Playing control panel WITHOUT thumbnail -> avoids accessory-less Section
    const playingNoThumbSnap = {
      ...player.getSnapshot(),
      humanCount: 1,
      status: 'playing' as const,
      voiceChannelId: 'vc1',
      voiceChannelName: 'Music',
      currentTrack: makeTrack(0, null),
      positionSec: 45,
      durationSec: 180,
    };
    const playingNoThumb = renderPlayerPanel(
      playingNoThumbSnap,
      settings,
      { isControlChannel: false },
    );
    const noThumbCheck = assertValidV2Payload(playingNoThumb);
    assert.equal(noThumbCheck.hasSection, false, 'Playing panel without thumbnail must not render Section without accessory');
    assert.equal(noThumbCheck.customIds.size, 10);
    assert.equal(noThumbCheck.customIds.has('player:join'), false);

    const noThumbLines = noThumbCheck.allText.split('\n');
    assert.ok(
      noThumbLines.includes('**作者**：Artist｜**點歌者**：Tester'),
      'Playing panel should render author and requester separated by ｜ without spaces',
    );
    assert.ok(
      !noThumbCheck.allText.includes('　｜') && !noThumbCheck.allText.includes('｜　'),
      'Playing panel should not contain full-width spaces around ｜',
    );
    const paramLineIndex = noThumbLines.indexOf(
      `音源：**YouTube 模式**｜音量：**${playingNoThumbSnap.volume}%**｜循環：**關閉**`,
    );
    assert.ok(
      paramLineIndex >= 0,
      'Playing panel should render compact playback parameters without spaces around ｜',
    );
    assert.ok(
      noThumbLines[paramLineIndex + 1]?.startsWith('預設清單：**'),
      'Playing panel should render default playlist parameter on the next line',
    );

    // 4. Ephemeral queue manager across empty, single-page, and multi-page queues
    assertValidV2Payload(buildEphemeralQueueManagerPayload(players, guildId, 0));
    assertValidV2Payload(toEphemeralV2(buildEphemeralQueueManagerPayload(players, guildId, 0)), {
      expectEphemeral: true,
    });

    const emptyManager = assertValidV2Payload(buildEphemeralQueueManagerPayload(players, guildId));
    assert.ok(emptyManager.customIds.has('qmgr:playlist:0'));
    assert.ok(!emptyManager.customIds.has('qmgr:remove:0'));
    const extraLists = Array.from({ length: 25 }, (_, i) => db.createDefaultPlaylist(guildId, '清單' + i));
    const first = buildEphemeralQueueManagerPayload(players, guildId);
    const firstMenu = (first.components[0].toJSON() as any).components
      .find((c: any) => c.components?.[0]?.custom_id === 'qmgr:playlist:0:0').components[0];
    assert.equal(firstMenu.options.length, 25);
    assert.equal(firstMenu.options[0].default, true);
    assert.equal(firstMenu.max_values, 1);
    assert.ok(assertValidV2Payload(first).customIds.has('qmgr:playlistNext:0:1'));
    player.selectDefaultPlaylist(extraLists[24].id);
    const last = assertValidV2Payload(buildEphemeralQueueManagerPayload(players, guildId));
    assert.ok(last.customIds.has('qmgr:playlist:0:1'));
    assert.ok(last.allText.includes('清單24'));

    player.enqueue([makeTrack(1), makeTrack(2), makeTrack(3)]);
    assertValidV2Payload(buildEphemeralQueueManagerPayload(players, guildId, 0, '✅ 已移除 1 首'));

    player.enqueue(Array.from({ length: 57 }, (_, i) => makeTrack(i + 4)));
    assertValidV2Payload(buildEphemeralQueueManagerPayload(players, guildId, 0));
    assertValidV2Payload(buildEphemeralQueueManagerPayload(players, guildId, 1));
    const separate = assertValidV2Payload(buildEphemeralQueueManagerPayload(players, guildId, 2));
    assert.ok(separate.customIds.has('qmgr:remove:2:1'));
    assert.ok(separate.customIds.has('qmgr:playlistPrev:2:0'));
    assert.ok(separate.customIds.has('qmgr:prev:1:1'));

    // 5. Playlist picker (with & without headerNotice / thumbnail, multi-page)
    const store = new PlaylistPickerStore();
    const sess1 = store.create({
      guildId,
      userId: 'u1',
      userName: 'Tester',
      voiceChannelId: 'vc1',
      headerNotice: '<@u1> 請選擇要從合輯加入的曲目（此選單將於 2 分鐘後自動清理）：',
      playlist: {
        id: 'pl1',
        title: 'Mix [Live]',
        url: 'https://www.youtube.com/watch?v=vid1&list=RD1',
        source: 'youtube',
        currentVideoId: 'vid1',
        currentEntryIndex: 0,
        totalCount: 60,
        entries: Array.from({ length: 60 }, (_, i) => ({
          index: i,
          trackKey: `yt_vid${i}`,
          title: `Mix Song ${i + 1}`,
          author: 'Artist',
          url: `https://www.youtube.com/watch?v=vid${i}`,
          durationSec: 200,
          thumbnail: i === 0 ? 'https://i.ytimg.com/vi/vid0/hqdefault.jpg' : null,
        })),
      },
    });
    const plPage0 = assertValidV2Payload(buildPlaylistPickerPayload(sess1, 0));
    assert.ok(plPage0.allText.includes('<@u1>'), 'Control-channel headerNotice should render inside V2 container');
    assert.equal(plPage0.hasThumbnail, true);
    assertValidV2Payload(buildPlaylistPickerPayload(sess1, 1));
    assertValidV2Payload(buildPlaylistPickerPayload(sess1, 2));

    // 6. Slash command views & action log & notice payloads
    assertValidV2Payload(buildQueueViewPayload(player.getSnapshot()));
    assertValidV2Payload(
      buildSearchPickerPayload('abc123', 'lofi beats', sess1.playlist.entries.slice(0, 10)),
    );
    assertValidV2Payload(
      toEphemeralV2(
        buildCacheStatusPayload({
          totalBytes: 1024 * 1024 * 120,
          maxBytes: 1024 * 1024 * 512,
          fileCount: 12,
          activeDownloads: 1,
          pendingDownloads: 3,
        }),
      ),
      { expectEphemeral: true },
    );
    const settingsCheck = assertValidV2Payload(
      toEphemeralV2(buildSettingsViewPayload(settings, globalSettings)),
      {
        expectEphemeral: true,
      },
    );
    assert.ok(
      settingsCheck.allText.includes('移除播放控制面板反應：開啟'),
      'Settings view should include controlPanelRemoveReactions status',
    );
    assert.ok(
      settingsCheck.allText.includes('限制同語音頻道操作：**關閉**'),
      'Settings view should include requireSameVoiceChannel status',
    );
    assert.ok(
      settingsCheck.allText.includes('暫停／繼續淡出淡入：**開啟 (0.8 秒)**'),
      'Settings view should include default pause fade status',
    );
    assert.ok(
      settingsCheck.allText.includes('接歌淡出淡入：**關閉**'),
      'Settings view should include default track fade status',
    );
    const enabledSettingsCheck = assertValidV2Payload(
      toEphemeralV2(
        buildSettingsViewPayload(
          {
            ...settings,
            requireSameVoiceChannel: true,
            trackFadeEnabled: true,
            trackFadeMode: 'crossfade',
            trackFadeSec: 4,
          },
          globalSettings,
        ),
      ),
      { expectEphemeral: true },
    );
    assert.ok(
      enabledSettingsCheck.allText.includes('限制同語音頻道操作：**開啟**'),
      'Settings view should reflect enabled requireSameVoiceChannel status',
    );
    assert.ok(
      enabledSettingsCheck.allText.includes('接歌淡出淡入：**開啟 (重疊 Crossfade • 4 秒)**'),
      'Settings view should reflect enabled crossfade track transition status',
    );
    assert.ok(
      settingsCheck.allText.includes('預設播放清單設定'),
      'Settings view should include default playlist settings section',
    );
    assert.ok(
      settingsCheck.allText.includes('限時網頁存取身分組：僅限管理員（有效時間：**30 分鐘**）'),
      'Settings view should include web access role and TTL',
    );

    // 6b. Ephemeral quick settings panel (normal member, eligible web member, and active Link button)
    const quickSettingsNormal = assertValidV2Payload(
      toEphemeralV2(
        buildEphemeralSettingsPayload({
          settings,
          defaultPlaylistCount: 2,
          canAccessWeb: false,
        }),
      ),
      { expectEphemeral: true },
    );
    assert.equal(quickSettingsNormal.customIds.has('cfg:toggle:normalizeVolume'), true);
    assert.equal(quickSettingsNormal.customIds.has('cfg:toggle:pauseFadeEnabled'), true);
    assert.equal(quickSettingsNormal.customIds.has('cfg:toggle:trackFadeEnabled'), true);
    assert.equal(quickSettingsNormal.customIds.has('cfg:toggle:autoResumeOnRejoin'), true);
    assert.equal(quickSettingsNormal.customIds.has('cfg:toggle:defaultPlaylistEnabled'), true);
    assert.equal(quickSettingsNormal.customIds.has('cfg:toggle:defaultPlaylistInterruptOnRequest'), true);
    assert.equal(quickSettingsNormal.customIds.has('cfg:web_link'), false);

    const quickSettingsWeb = assertValidV2Payload(
      toEphemeralV2(
        buildEphemeralSettingsPayload({
          settings,
          defaultPlaylistCount: 2,
          canAccessWeb: true,
        }),
      ),
      { expectEphemeral: true },
    );
    assert.equal(quickSettingsWeb.customIds.has('cfg:web_link'), true);

    const quickSettingsWithLink = assertValidV2Payload(
      toEphemeralV2(
        buildEphemeralSettingsPayload({
          settings,
          defaultPlaylistCount: 2,
          canAccessWeb: true,
          notice: '✅ 已產生限時網頁連結',
          webLink: {
            url: 'https://muse.example.com/api/auth/magic?token=abc.def',
            expiresAt: Date.now() + 30 * 60_000,
          },
        }),
      ),
      { expectEphemeral: true },
    );
    assert.ok(quickSettingsWithLink.allText.includes('限時網頁控制台'));

    const defaultViewCheck = assertValidV2Payload(
      toEphemeralV2(
        buildDefaultPlaylistViewPayload(
          [
            {
              id: 'dp-1',
              guildId,
              position: 0,
              trackKey: 'yt_dp1',
              title: 'Default Radio Track',
              author: 'Lofi Girl',
              url: 'https://www.youtube.com/watch?v=dp1',
              durationSec: 240,
              thumbnail: null,
              source: 'youtube',
              addedById: 'u1',
              addedByName: 'Tester',
              addedAt: Date.now(),
              cacheState: 'cached',
              cacheProgress: 100,
            },
          ],
          settings,
          1,
        ),
      ),
      { expectEphemeral: true },
    );
    assert.ok(defaultViewCheck.allText.includes('Default Radio Track'));

    const playingDefaultPanel = renderPlayerPanel(
      {
        ...player.getSnapshot(),
        status: 'playing',
        voiceChannelId: 'vc1',
        voiceChannelName: 'Music',
        currentTrack: { ...makeTrack(0, null), isDefaultPlaylist: true, requesterName: '預設播放清單' },
        playingDefaultPlaylist: true,
        defaultPlaylistEnabled: true,
        defaultPlaylistCount: 3,
      },
      settings,
      { isControlChannel: true },
    );
    const playingDefaultCheck = assertValidV2Payload(playingDefaultPanel);
    assert.ok(playingDefaultCheck.allText.includes('📻 預設播放清單'));
    assertValidV2Payload(
      buildActionLogPayload({
        id: 1,
        guildId,
        actorId: 'u1',
        actorName: 'Tester',
        source: 'discord',
        action: '點歌加入佇列',
        details: 'Song #1 (03:00)',
        createdAt: Date.now(),
      }),
    );

    const errNotice = buildV2NoticePayload('❌ 發生錯誤');
    assertValidV2Payload(errNotice);
    assert.equal(
      (errNotice.components[0].toJSON() as SerializedComponent).accent_color,
      V2_COLORS.danger,
    );

    assert.equal(
      formatMarkdownLink('Track [Remix]', 'https://example.com/a'),
      '[Track \\[Remix\\]](<https://example.com/a>)',
    );
  } finally {
    players.shutdownAll();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
