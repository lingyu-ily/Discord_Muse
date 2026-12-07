import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} from 'discord.js';
import type { GuildPlayerSnapshot, GuildSettings, LoopMode } from '../types/music.js';
import { buildProgressBar, formatDuration, truncate } from '../utils/format.js';

const LOOP_LABELS: Record<LoopMode, string> = {
  off: '關閉',
  queue: '佇列循環',
  track: '單曲循環',
};

function cacheBadge(state: string, progress: number): string {
  switch (state) {
    case 'cached':
      return '💾 已緩存';
    case 'downloading':
      return `⏳ 緩存中 ${progress}%`;
    case 'queued':
      return '📥 排隊緩存';
    case 'failed':
      return '⚠️ 串流模式';
    default:
      return '☁️ 待機';
  }
}

export function renderPlayerPanel(
  snap: GuildPlayerSnapshot,
  settings: GuildSettings,
  options: { isControlChannel?: boolean } = {},
): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
} {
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
      ? 0x6366f1
      : snap.status === 'paused'
        ? 0xf59e0b
        : 0x334155;

  const embed = new EmbedBuilder().setColor(color);

  if (track) {
    embed
      .setAuthor({ name: `${statusLabel} • ${snap.voiceChannelName ?? '未連線語音頻道'}` })
      .setTitle(truncate(track.title, 250))
      .setURL(track.url);

    if (track.thumbnail) {
      embed.setThumbnail(track.thumbnail);
    }

    const bar = buildProgressBar(snap.positionSec, track.durationSec, 16);
    const timeText =
      track.durationSec > 0
        ? `\`${formatDuration(snap.positionSec)}\` ${bar} \`${formatDuration(track.durationSec)}\``
        : `\`${formatDuration(snap.positionSec)}\` • 直播 / 未知長度`;

    const descLines = [
      `**作者**：${truncate(track.author, 80)}　｜　**點歌者**：${truncate(track.requesterName, 40)}`,
      timeText,
    ];

    if (snap.emptyLeaveAt) {
      const unix = Math.floor(snap.emptyLeaveAt / 1000);
      descLines.push(`⚠️ **頻道目前無聆聽者** — 將於 <t:${unix}:R> 自動退出語音頻道`);
    }

    embed.setDescription(descLines.join('\n'));
  } else {
    embed
      .setAuthor({ name: `${statusLabel}${snap.voiceChannelName ? ` • ${snap.voiceChannelName}` : ''}` })
      .setTitle('Discord Muse 音樂控制台')
      .setDescription(
        options.isControlChannel && settings.controlChannelDirectRequest
          ? '目前沒有正在播放的歌曲。\n👇 **直接在此頻道下方輸入欄貼上音樂連結（支援 `&list=` 合輯）或輸入歌名即可點歌！**'
          : '目前沒有正在播放的歌曲。點擊下方「🔗 貼上連結點歌」或使用 `/play` 開始播放。',
      );

    if (snap.emptyLeaveAt) {
      const unix = Math.floor(snap.emptyLeaveAt / 1000);
      embed.addFields({
        name: '⏳ 無人退出倒數',
        value: `頻道目前無人，將於 <t:${unix}:R> 自動離開語音頻道。`,
      });
    }
  }

  const normText = snap.normalizeVolume ? `開啟 (${snap.normalizeTargetLufs} LUFS)` : '關閉';
  embed.addFields(
    {
      name: '🎛️ 播放參數',
      value: [
        `音量：**${snap.volume}%**`,
        `循環：**${LOOP_LABELS[snap.loopMode]}**`,
        `標準化音量：**${normText}**`,
        track ? `緩存：**${cacheBadge(track.cacheState, track.cacheProgress)}**` : null,
      ]
        .filter(Boolean)
        .join('　｜　'),
    },
    {
      name: `📜 待播佇列 (${snap.queue.length} 首)`,
      value:
        snap.queue.length === 0
          ? '*佇列目前為空*'
          : snap.queue
              .slice(0, 5)
              .map((q, idx) => {
                const icon = q.cacheState === 'cached' ? '💾' : q.cacheState === 'downloading' ? '⏳' : '🎵';
                return `\`${idx + 1}.\` ${icon} [${truncate(q.title, 48)}](${q.url}) \`[${formatDuration(q.durationSec)}]\``;
              })
              .join('\n') + (snap.queue.length > 5 ? `\n*...還有 ${snap.queue.length - 5} 首，點擊「管理佇列」檢視或移除*` : ''),
    },
  );

  const footerText =
    options.isControlChannel && settings.controlChannelDirectRequest
      ? '💡 直接在此頻道輸入欄貼上連結或歌名即可點歌（支援 &list= 合輯選單） • 點擊「管理佇列」開啟個人專屬移除選單'
      : '💡 點擊「管理佇列」可開啟僅限自己可見的移除選單 • 支援 &list= 合輯選單';
  embed.setFooter({ text: footerText }).setTimestamp();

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
      .setDisabled(!track && snap.queue.length === 0),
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
      .setCustomId('player:shuffle')
      .setEmoji('🔀')
      .setLabel('打亂')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(snap.queue.length < 2),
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

  return { embeds: [embed], components: [row1, row2] };
}
