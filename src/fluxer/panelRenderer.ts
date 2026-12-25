import { EmbedBuilder } from '@fluxerjs/core';
import type { GuildPlayerSnapshot, GuildSettings } from '../types/music.js';
import { buildProgressBar, formatDuration, truncate } from '../utils/format.js';

export const FLUXER_PANEL_REACTIONS = [
  '⏯️',
  '⏮️',
  '⏭️',
  '⏹️',
  '🔁',
  '🔀',
  '🔉',
  '🔊',
  '👋',
] as const;

export type FluxerPanelReaction = (typeof FLUXER_PANEL_REACTIONS)[number];

export function isFluxerPanelReaction(emoji: string): emoji is FluxerPanelReaction {
  return (FLUXER_PANEL_REACTIONS as readonly string[]).includes(emoji);
}

const LOOP_TEXT = {
  off: '關閉',
  track: '單曲',
  queue: '佇列',
} as const;

const SOURCE_TEXT = {
  youtube: 'YouTube',
  spotify: 'Spotify',
  dual: '雙模式',
} as const;

export function renderFluxerPlayerPanel(
  snap: GuildPlayerSnapshot,
  settings: GuildSettings,
  prefix = '!',
): { embeds: EmbedBuilder[] } {
  const track = snap.currentTrack;

  let statusHeader = '⏹️ 待機中 — 準備播放音樂';
  let color = 0x475569;
  if (snap.status === 'playing') {
    statusHeader = snap.playingDefaultPlaylist ? '🎶 預設歌單播放中' : '🎵 正在播放';
    color = 0x06b6d4;
  } else if (snap.status === 'buffering') {
    statusHeader = '⏳ 緩衝載入中…';
    color = 0x38bdf8;
  } else if (snap.status === 'paused') {
    statusHeader = snap.pausedByEmptyChannel ? '⏸️ 已暫停（頻道無人）' : '⏸️ 已暫停';
    color = 0xf59e0b;
  }

  const descLines: string[] = [];
  if (track) {
    const bar = buildProgressBar(snap.positionSec, track.durationSec, 16);
    descLines.push(`**[${truncate(track.title, 85)}](${track.url})**`);
    descLines.push(`${truncate(track.author, 50)} • 點歌者：${track.requesterName}`);
    descLines.push('');
    descLines.push(
      `\`${bar}\` **${formatDuration(snap.positionSec)} / ${formatDuration(track.durationSec)}**`,
    );
  } else {
    descLines.push(
      settings.controlChannelDirectRequest
        ? `直接在此頻道貼入音樂連結或輸入關鍵字即可點歌，或使用 \`${prefix}play\`。`
        : `使用 \`${prefix}play <網址/關鍵字>\` 開始播放音樂。`,
    );
  }

  if (snap.emptyLeaveAt) {
    const remainSec = Math.max(1, Math.round((snap.emptyLeaveAt - Date.now()) / 1000));
    descLines.push('');
    descLines.push(`⏳ 語音頻道目前無人，約 **${remainSec} 秒**後自動離開（有人加入即自動續播）。`);
  }

  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(statusHeader)
    .setDescription(descLines.join('\n'));

  if (track?.thumbnail) {
    embed.setThumbnail(track.thumbnail);
  }

  const upcoming = snap.queue.slice(0, 5);
  const queueValue =
    upcoming.length === 0
      ? '（佇列為空）'
      : upcoming
          .map(
            (q, i) =>
              `\`${i + 1}.\` [${truncate(q.title, 48)}](${q.url}) \`[${formatDuration(q.durationSec)}]\``,
          )
          .join('\n') +
        (snap.queue.length > 5 ? `\n… 另有 ${snap.queue.length - 5} 首` : '');

  embed.addFields(
    {
      name: `📋 待播佇列（${snap.queue.length} 首）`,
      value: queueValue,
      inline: false,
    },
    {
      name: '📊 播放資訊',
      value: [
        `🔊 頻道：${snap.voiceChannelName ?? '未連線'}`,
        `🔈 音量：${snap.volume}%`,
        `🔁 循環：${LOOP_TEXT[snap.loopMode]}`,
        `🎼 音源：${SOURCE_TEXT[snap.playbackSourceMode]}`,
        `🎶 預設歌單：${snap.activeDefaultPlaylistName}（${snap.defaultPlaylistCount} 首${snap.defaultPlaylistEnabled ? '' : '・停用'}）`,
      ].join(' ｜ '),
      inline: false,
    },
    {
      name: '🎛️ 表情控制按鈕',
      value: '⏯️ 暫停/播放 ｜ ⏮️ 上一首 ｜ ⏭️ 下一首 ｜ ⏹️ 停止 ｜ 🔁 循環 ｜ 🔀 隨機 ｜ 🔉/🔊 音量 ｜ 👋 離開',
      inline: false,
    },
  );

  embed.setFooter({
    text: settings.controlChannelDirectRequest
      ? `在此頻道直接輸入連結/關鍵字點歌 • ${prefix}help 查看完整指令`
      : `使用 ${prefix}play 點歌 • ${prefix}help 查看完整指令`,
  });

  return { embeds: [embed] };
}
