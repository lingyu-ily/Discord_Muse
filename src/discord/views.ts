import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  escapeMarkdown,
  ContainerBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
} from 'discord.js';
import type {
  ActionLogEntry,
  ActionSource,
  DefaultPlaylistTrack,
  GlobalSettings,
  GuildPlayerSnapshot,
  GuildSettings,
  PlaybackSourceMode,
  PlaylistEntry,
  SpotifyCacheStats,
} from '../types/music.js';
import { formatBytes, formatDuration, truncate } from '../utils/format.js';
import {
  V2_COLORS,
  createDivider,
  createTextDisplay,
  formatTrackLink,
  toV2Payload,
  type V2MessagePayload,
} from './v2Components.js';

export const ACTION_SOURCE_BADGES: Record<ActionSource, { label: string; color: number }> = {
  discord: { label: 'Discord', color: V2_COLORS.discord },
  fluxer: { label: 'Fluxer', color: 0x06b6d4 },
  web: { label: '網頁後台', color: V2_COLORS.success },
  system: { label: '系統', color: V2_COLORS.warning },
};

export function buildQueueViewPayload(snap: GuildPlayerSnapshot): V2MessagePayload {
  const lines =
    snap.queue.length === 0
      ? '*目前待播佇列為空*'
      : snap.queue
          .slice(0, 15)
          .map(
            (q, i) =>
              `\`${i + 1}.\` ${q.cacheState === 'cached' ? '💾' : '🎵'} ${formatTrackLink(q.title, q.url, 55)} \`[${formatDuration(q.durationSec)}]\``,
          )
          .join('\n') + (snap.queue.length > 15 ? `\n\n*...共 ${snap.queue.length} 首曲目*` : '');

  const currentLine = snap.currentTrack
    ? `**正在播放**：${snap.playingDefaultPlaylist ? '📻 ' : ''}${formatTrackLink(snap.currentTrack.title, snap.currentTrack.url, 65)} \`[${formatDuration(snap.currentTrack.durationSec)}]\``
    : null;

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId('player:manage_queue')
      .setEmoji('🗂️')
      .setLabel('管理佇列與預設歌單（僅自己可見）')
      .setStyle(ButtonStyle.Primary),
  );

  const container = new ContainerBuilder()
    .setAccentColor(V2_COLORS.primary)
    .addTextDisplayComponents(
      createTextDisplay(
        [`### 📜 待播佇列 (${snap.queue.length} 首)`, currentLine].filter(Boolean).join('\n'),
      ),
    )
    .addSeparatorComponents(createDivider())
    .addTextDisplayComponents(createTextDisplay(lines))
    .addSeparatorComponents(createDivider())
    .addActionRowComponents(row);

  return toV2Payload(container);
}

export function buildSearchPickerPayload(
  sessionId: string,
  query: string,
  results: PlaylistEntry[],
): V2MessagePayload {
  const previewLines = results
    .slice(0, 5)
    .map(
      (r, i) =>
        `\`${i + 1}.\` ${formatTrackLink(r.title, r.url, 52)} \`[${formatDuration(r.durationSec)}]\``,
    )
    .join('\n');

  const select = new StringSelectMenuBuilder()
    .setCustomId(`searchpick:${sessionId}`)
    .setPlaceholder('選擇要加入佇列的歌曲（可複選）...')
    .setMinValues(1)
    .setMaxValues(results.length)
    .addOptions(
      results.map((r, i) =>
        new StringSelectMenuOptionBuilder()
          .setLabel(truncate(`${i + 1}. ${r.title}`, 98))
          .setDescription(truncate(`${r.author} • ${formatDuration(r.durationSec)}`, 98))
          .setValue(String(i)),
      ),
    );

  const container = new ContainerBuilder()
    .setAccentColor(V2_COLORS.primary)
    .addTextDisplayComponents(
      createTextDisplay(
        [
          `### 🔎 「${truncate(query, 60)}」的搜尋結果`,
          `共找到 **${results.length}** 筆結果，請從下方選單勾選要加入佇列的曲目：`,
          previewLines,
          results.length > 5 ? `*...完整 ${results.length} 筆請於下方選單檢視*` : null,
        ]
          .filter(Boolean)
          .join('\n'),
      ),
    )
    .addSeparatorComponents(createDivider())
    .addActionRowComponents(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select),
    )
    .addTextDisplayComponents(createTextDisplay('-# 選擇曲目後將自動加入佇列並開始背景緩存'));

  return toV2Payload(container);
}

export const PLAYBACK_SOURCE_MODE_LABELS: Record<PlaybackSourceMode, string> = {
  youtube: 'YouTube 模式（預設）',
  spotify: 'Spotify 模式（原生下載）',
  dual: '雙模式（YouTube + Spotify）',
};

export function buildCacheStatusPayload(
  stats: {
    totalBytes: number;
    maxBytes: number;
    fileCount: number;
    activeDownloads: number;
    pendingDownloads: number;
  } | null,
  spotifyStats: SpotifyCacheStats | null = null,
): V2MessagePayload {
  const container = new ContainerBuilder().setAccentColor(V2_COLORS.success);

  if (stats) {
    container.addTextDisplayComponents(
      createTextDisplay(
        [
          '### 💾 YouTube 音樂預先緩存狀態 (`data/cache`)',
          `**已使用空間**：${formatBytes(stats.totalBytes)} / ${formatBytes(stats.maxBytes)}`,
          `**已緩存曲目數**：${stats.fileCount} 首`,
          `**背景下載任務**：下載中 ${stats.activeDownloads} / 排隊 ${stats.pendingDownloads}`,
        ].join('\n'),
      ),
    );
  }

  if (spotifyStats) {
    if (stats) container.addSeparatorComponents(createDivider());
    container.addTextDisplayComponents(
      createTextDisplay(
        [
          '### 🟢 Spotify 獨立音訊快取狀態 (`data/spotify-cache`)',
          `**快取開關**：${spotifyStats.enabled ? '開啟' : '關閉（播完即清理暫存）'}`,
          `**已使用空間**：${formatBytes(spotifyStats.totalBytes)} / ${formatBytes(spotifyStats.maxBytes)}`,
          `**已快取曲目數**：${spotifyStats.fileCount} 首`,
          `**背景下載任務**：下載中 ${spotifyStats.activeDownloads} / 排隊 ${spotifyStats.pendingDownloads}`,
        ].join('\n'),
      ),
    );
  }

  return toV2Payload(container);
}

export function buildSettingsViewPayload(
  s: GuildSettings,
  g: GlobalSettings,
): V2MessagePayload {
  const container = new ContainerBuilder()
    .setAccentColor(V2_COLORS.primary)
    .addTextDisplayComponents(createTextDisplay('### ⚙️ 伺服器音樂機器人設定'))
    .addSeparatorComponents(createDivider())
    .addTextDisplayComponents(
      createTextDisplay(
        [
          '**📺 播放控制與紀錄頻道**',
          `控制頻道：${s.controlChannelId ? `<#${s.controlChannelId}>` : '未設定'}`,
          `控制頻道直接貼連結點歌：${s.controlChannelDirectRequest ? '開啟' : '關閉'}`,
          `移除播放控制面板反應：${s.controlPanelRemoveReactions ? '開啟' : '關閉'}`,
          `操作回饋模式：\`${s.actionReplyMode}\`（公開回覆自刪秒數：${s.actionReplyDeleteSec} 秒）`,
          `私人通知自動刪除：${s.ephemeralAutoDeleteEnabled ? '開啟' : '關閉'}（${s.ephemeralDeleteSec} 秒）`,
          `操作紀錄頻道：${s.logChannelId ? `<#${s.logChannelId}>` : '未設定'}（${s.logEnabled ? '開啟' : '關閉'}）`,
        ].join('\n'),
      ),
    )
    .addSeparatorComponents(createDivider())
    .addTextDisplayComponents(
      createTextDisplay(
        [
          '**🎚️ 音訊與無人退房設定**',
          `播放音源模式：**${PLAYBACK_SOURCE_MODE_LABELS[s.playbackSourceMode]}**`,
          `預設音量：**${s.defaultVolume}%**`,
          `標準化音量 (EBU R128)：**${s.normalizeVolume ? `開啟 (${s.normalizeTargetLufs} LUFS)` : '關閉'}**`,
          `暫停／繼續淡出淡入：**${s.pauseFadeEnabled ? `開啟 (${s.pauseFadeSec} 秒)` : '關閉'}**`,
          `接歌淡出淡入：**${s.trackFadeEnabled ? `開啟 (${s.trackFadeMode === 'crossfade' ? '重疊 Crossfade' : '依序淡出再淡入'} • ${s.trackFadeSec} 秒)` : '關閉'}**`,
          `無人自動退出時間：**${s.emptyChannelTimeoutSec === 0 ? '永不退出' : `${s.emptyChannelTimeoutSec} 秒`}**`,
          `有人回房自動續播：**${s.autoResumeOnRejoin ? '開啟' : '關閉'}**`,
          `DJ 身分組：${s.djRoleId ? `<@&${s.djRoleId}>` : '無限制'}`,
          `限時網頁存取身分組：${s.webAccessRoleId ? `<@&${s.webAccessRoleId}>` : '僅限管理員'}（有效時間：**${s.webAccessTtlMin} 分鐘**）`,
          `限制同語音頻道操作：**${s.requireSameVoiceChannel ? '開啟' : '關閉'}**`,
        ].join('\n'),
      ),
    )
    .addSeparatorComponents(createDivider())
    .addTextDisplayComponents(
      createTextDisplay(
        [
          '**📻 預設播放清單設定**',
          `自動播放預設清單：**${s.defaultPlaylistEnabled ? '開啟' : '關閉'}**`,
          `播放順序：**${s.defaultPlaylistMode === 'sequential' ? '依序循環' : '隨機播放'}**`,
          `有人點歌時立即插播：**${s.defaultPlaylistInterruptOnRequest ? '開啟（立即切歌）' : '關閉（等本首播完）'}**`,
        ].join('\n'),
      ),
    )
    .addSeparatorComponents(createDivider())
    .addTextDisplayComponents(
      createTextDisplay(
        [
          '**📡 RPC 播放狀態顯示**',
          `Bot 活動狀態（全域）：**${g.rpcPresenceEnabled ? `開啟 (${g.rpcActivityType})` : '關閉'}**`,
          `語音頻道狀態列：**${s.voiceStatusEnabled ? `開啟 (\`${s.voiceStatusTemplate}\`)` : '關閉'}**`,
        ].join('\n'),
      ),
    );

  return toV2Payload(container);
}

export function buildActionLogPayload(entry: ActionLogEntry): V2MessagePayload {
  const badge = ACTION_SOURCE_BADGES[entry.source];
  const unix = Math.floor(entry.createdAt / 1000);

  const container = new ContainerBuilder()
    .setAccentColor(badge.color)
    .addTextDisplayComponents(
      createTextDisplay(
        [
          `-# [${badge.label}] ${entry.actorName}`,
          `**${entry.action}**`,
          entry.details,
          `-# <t:${unix}:f>`,
        ].join('\n'),
      ),
    );

  return toV2Payload(container);
}

export function buildDefaultPlaylistViewPayload(
  tracks: DefaultPlaylistTrack[],
  settings: GuildSettings,
  requestedPage = 1,
  playlistName = '預設歌單',
): V2MessagePayload {
  const pageSize = 15;
  const totalPages = Math.max(1, Math.ceil(tracks.length / pageSize));
  const page = Math.max(1, Math.min(totalPages, Math.floor(requestedPage)));
  const start = (page - 1) * pageSize;
  const slice = tracks.slice(start, start + pageSize);

  const modeLabel = settings.defaultPlaylistMode === 'sequential' ? '依序循環' : '隨機播放';
  const interruptLabel = settings.defaultPlaylistInterruptOnRequest ? '立即插播' : '等本首播完';

  const listBody =
    slice.length === 0
      ? '*目前預設播放清單為空，請使用 `/default-playlist add` 或網頁後台新增歌曲。*'
      : slice
          .map(
            (t, idx) =>
              `\`${start + idx + 1}.\` ${t.cacheState === 'cached' ? '💾' : '📻'} ${formatTrackLink(t.title, t.url, 52)} \`[${formatDuration(t.durationSec)}]\``,
          )
          .join('\n') +
        (totalPages > 1 ? `\n\n*第 ${page} / ${totalPages} 頁（共 ${tracks.length} 首）*` : '');

  const container = new ContainerBuilder()
    .setAccentColor(settings.defaultPlaylistEnabled ? V2_COLORS.primary : V2_COLORS.idle)
    .addTextDisplayComponents(
      createTextDisplay(
        [
          `### 📻 預設播放清單 · ${escapeMarkdown(playlistName)} (${tracks.length} 首)`,
          `狀態：**${settings.defaultPlaylistEnabled ? '已啟用' : '已停用'}**　｜　順序：**${modeLabel}**　｜　新點歌：**${interruptLabel}**`,
        ].join('\n'),
      ),
    )
    .addSeparatorComponents(createDivider())
    .addTextDisplayComponents(createTextDisplay(listBody))
    .addSeparatorComponents(createDivider(false))
    .addTextDisplayComponents(
      createTextDisplay(
        '-# 指令：`/default-playlist add` 新增 • `/default-playlist remove` 移除 • `/default-playlist config` 調整設定',
      ),
    );

  return toV2Payload(container);
}
