import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  escapeMarkdown,
  ContainerBuilder,
  SectionBuilder,
  ThumbnailBuilder,
} from 'discord.js';
import type {
  GuildPlayerSnapshot,
  GuildSettings,
  LoopMode,
  PlaybackSourceMode,
} from '../types/music.js';
import { buildProgressBar, formatDuration, truncate } from '../utils/format.js';
import {
  V2_COLORS,
  createDivider,
  createTextDisplay,
  formatTrackLink,
  isValidHttpUrl,
  toV2Payload,
  type V2MessagePayload,
} from './v2Components.js';

const LOOP_LABELS: Record<LoopMode, string> = {
  off: '關閉',
  queue: '佇列循環',
  track: '單曲循環',
};

const SOURCE_MODE_LABELS: Record<PlaybackSourceMode, string> = {
  youtube: 'YouTube 模式',
  spotify: 'Spotify 模式',
  dual: '雙模式',
};

export function renderPlayerPanel(
  snap: GuildPlayerSnapshot,
  settings: GuildSettings,
  options: { isControlChannel?: boolean } = {},
): V2MessagePayload {
  const track = snap.currentTrack;
  const isPlaying = snap.status === 'playing';
  const isPaused = snap.status === 'paused';

  const statusLabel =
    snap.status === 'playing'
      ? '▶️ 正在播放'
      : snap.status === 'paused'
        ? snap.pausedByEmptyChannel
          ? '⏸️ 頻道無人已暫停'
          : '⏸️ 已暫停'
        : snap.status === 'buffering'
          ? '⏳ 緩衝載入中...'
          : '⏹️ 待機中';

  const color =
    snap.status === 'playing'
      ? V2_COLORS.primary
      : snap.status === 'paused'
        ? V2_COLORS.warning
        : V2_COLORS.idle;

  const container = new ContainerBuilder().setAccentColor(color);

  if (track) {
    const bar = buildProgressBar(snap.positionSec, track.durationSec, 16);
    const timeText =
      track.durationSec > 0
        ? `\`${formatDuration(snap.positionSec)}\` ${bar} \`${formatDuration(track.durationSec)}\``
        : `\`${formatDuration(snap.positionSec)}\` • 直播 / 未知長度`;

    const headerLines = [
      `-# ${statusLabel}${snap.spotifyConnectActive ? ' • 🟢 Spotify Connect 投放中' : ''}${snap.playingDefaultPlaylist ? ' • 📻 預設播放清單' : ''} • ${snap.voiceChannelName ?? '未連線語音頻道'}`,
      `### ${formatTrackLink(track.title, track.url, 200)}`,
      `**作者**：${truncate(track.author, 80)}　｜　**點歌者**：${truncate(track.requesterName, 40)}`,
      timeText,
    ];

    if (snap.emptyLeaveAt) {
      const unix = Math.floor(snap.emptyLeaveAt / 1000);
      headerLines.push(`⚠️ **頻道目前無聆聽者** — 將於 <t:${unix}:R> 自動退出語音頻道`);
    }

    const headerText = createTextDisplay(headerLines.join('\n'));

    if (isValidHttpUrl(track.thumbnail)) {
      const section = new SectionBuilder()
        .addTextDisplayComponents(headerText)
        .setThumbnailAccessory(
          new ThumbnailBuilder()
            .setURL(track.thumbnail)
            .setDescription(truncate(track.title, 100)),
        );
      container.addSectionComponents(section);
    } else {
      container.addTextDisplayComponents(headerText);
    }
  } else {
    const idleLines = [
      `-# ${statusLabel}${snap.spotifyConnectActive ? ' • 🟢 Spotify Connect 投放待命中' : ''} • ${snap.voiceChannelName ?? '未連線語音頻道'}`,
      '### Discord Muse 音樂控制台',
      snap.spotifyConnectActive
        ? '🟢 **Spotify Connect 投放已開啟！**\n請於手機或電腦的官方 Spotify App 選擇本機器人裝置即可直接播放，或直接點歌切回佇列模式。'
        : options.isControlChannel && settings.controlChannelDirectRequest
          ? '目前沒有正在播放的歌曲。\n👇 **直接在此頻道輸入音樂連結或輸入歌名即可點歌！**'
          : '目前沒有正在播放的歌曲。\n點擊下方「🔗 貼上連結點歌」或使用 `/play` 開始播放。',
    ];

    if (snap.emptyLeaveAt) {
      const unix = Math.floor(snap.emptyLeaveAt / 1000);
      idleLines.push(`⏳ **無人退出倒數**：頻道目前無人，將於 <t:${unix}:R> 自動離開語音頻道。`);
    }

    container.addTextDisplayComponents(createTextDisplay(idleLines.join('\n')));
  }

  const queueContent =
    snap.queue.length === 0
      ? '*佇列目前為空*'
      : snap.queue
          .slice(0, 5)
          .map(
            (q, idx) =>
              `\`${idx + 1}.\` 🎵 ${formatTrackLink(q.title, q.url, 48)} \`[${formatDuration(q.durationSec)}]\``,
          )
          .join('\n') +
        (snap.queue.length > 5
          ? `\n*...還有 ${snap.queue.length - 5} 首，點擊「管理佇列」檢視或移除*`
          : '');

  const defaultSummary =
    snap.defaultPlaylistEnabled && snap.defaultPlaylistCount > 0
      ? `開啟（${snap.defaultPlaylistCount} 首 • ${snap.defaultPlaylistMode === 'sequential' ? '依序' : '隨機'}${snap.defaultPlaylistSuppressed ? ' • 已手動停止' : ''}）`
      : snap.defaultPlaylistEnabled
        ? '開啟（尚未加入曲目）'
        : `關閉（${snap.defaultPlaylistCount} 首）`;

  container
    .addSeparatorComponents(createDivider(true))
    .addTextDisplayComponents(
      createTextDisplay(
        [
          '**🎛️ 播放參數**',
          `音源：**${SOURCE_MODE_LABELS[snap.playbackSourceMode]}**　｜　音量：**${snap.volume}%**　｜　循環：**${LOOP_LABELS[snap.loopMode]}**　｜　預設清單：**${escapeMarkdown(snap.activeDefaultPlaylistName)} • ${defaultSummary}**`,
        ].join('\n'),
      ),
    )
    .addSeparatorComponents(createDivider(false))
    .addTextDisplayComponents(
      createTextDisplay(`**📜 待播佇列 (${snap.queue.length} 首)**\n${queueContent}`),
    );

  const joinRow = !snap.voiceChannelId || snap.humanCount === 0
    ? new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId('player:join')
          .setEmoji('🔊')
          .setLabel('加入語音頻道')
          .setStyle(ButtonStyle.Success),
      )
    : null;

  const canStartDefault =
    Boolean(snap.voiceChannelId) &&
    snap.defaultPlaylistEnabled &&
    snap.defaultPlaylistCount > 0;

  const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId('player:previous')
      .setEmoji('⏮️')
      .setLabel('上一首')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!track && snap.historyCount === 0),
    new ButtonBuilder()
      .setCustomId('player:toggle')
      .setEmoji(isPlaying ? '⏸️' : '▶️')
      .setLabel(isPlaying ? '暫停' : isPaused ? '繼續' : '播放')
      .setStyle(isPlaying ? ButtonStyle.Primary : ButtonStyle.Success)
      .setDisabled(!track && snap.queue.length === 0 && !canStartDefault),
    new ButtonBuilder()
      .setCustomId('player:skip')
      .setEmoji('⏭️')
      .setLabel('跳過')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!track),
    new ButtonBuilder()
      .setCustomId('player:stop')
      .setEmoji('⏹️')
      .setLabel('停止')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(!track && snap.queue.length === 0),
    new ButtonBuilder()
      .setCustomId('player:loop')
      .setEmoji(snap.loopMode === 'track' ? '🔂' : '🔁')
      .setLabel(LOOP_LABELS[snap.loopMode])
      .setStyle(snap.loopMode === 'off' ? ButtonStyle.Secondary : ButtonStyle.Primary),
  );

  const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId('player:vol_down')
      .setEmoji('🔉')
      .setLabel('-10%')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('player:vol_up')
      .setEmoji('🔊')
      .setLabel('+10%')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('player:settings')
      .setEmoji('⚙️')
      .setLabel('設定')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('player:manage_queue')
      .setEmoji('🗂️')
      .setLabel('管理佇列')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId('player:add_modal')
      .setEmoji('🔗')
      .setLabel('貼上連結點歌')
      .setStyle(ButtonStyle.Success),
  );

  const footerText =
    options.isControlChannel && settings.controlChannelDirectRequest
      ? '💡 直接在此頻道輸入欄貼上連結或歌名即可點歌'
      : '💡 直接在此頻道輸入欄貼上連結或歌名即可點歌';
  const updatedUnix = Math.floor(Date.now() / 1000);

  const actionRows = joinRow ? [joinRow, row1, row2] : [row1, row2];

  container
    .addSeparatorComponents(createDivider(true))
    .addActionRowComponents(...actionRows)
    .addTextDisplayComponents(createTextDisplay(`-# ${footerText} • <t:${updatedUnix}:T>`));

  return toV2Payload(container);
}
