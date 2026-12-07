import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
} from 'discord.js';
import type {
  ActionLogEntry,
  ActionSource,
  GlobalSettings,
  GuildPlayerSnapshot,
  GuildSettings,
  PlaylistEntry,
} from '../types/music.js';
import { formatBytes, formatDuration, truncate } from '../utils/format.js';
import {
  V2_COLORS,
  createDivider,
  createTextDisplay,
  formatMarkdownLink,
  toV2Payload,
  type V2MessagePayload,
} from './v2Components.js';

export const ACTION_SOURCE_BADGES: Record<ActionSource, { label: string; color: number }> = {
  discord: { label: 'Discord', color: V2_COLORS.discord },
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
              `\`${i + 1}.\` ${q.cacheState === 'cached' ? '💾' : '🎵'} ${formatMarkdownLink(truncate(q.title, 55), q.url)} \`[${formatDuration(q.durationSec)}]\``,
          )
          .join('\n') + (snap.queue.length > 15 ? `\n\n*...共 ${snap.queue.length} 首曲目*` : '');

  const currentLine = snap.currentTrack
    ? `**正在播放**：${formatMarkdownLink(truncate(snap.currentTrack.title, 65), snap.currentTrack.url)} \`[${formatDuration(snap.currentTrack.durationSec)}]\``
    : null;

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId('player:manage_queue')
      .setEmoji('🗂️')
      .setLabel('管理佇列（僅自己可見移除選單）')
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
        `\`${i + 1}.\` ${formatMarkdownLink(truncate(r.title, 52), r.url)} \`[${formatDuration(r.durationSec)}]\``,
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

export function buildCacheStatusPayload(stats: {
  totalBytes: number;
  maxBytes: number;
  fileCount: number;
  activeDownloads: number;
  pendingDownloads: number;
}): V2MessagePayload {
  const container = new ContainerBuilder()
    .setAccentColor(V2_COLORS.success)
    .addTextDisplayComponents(
      createTextDisplay(
        [
          '### 💾 音樂預先緩存狀態',
          `**已使用空間**：${formatBytes(stats.totalBytes)} / ${formatBytes(stats.maxBytes)}`,
          `**已緩存曲目數**：${stats.fileCount} 首`,
          `**背景下載任務**：下載中 ${stats.activeDownloads} / 排隊 ${stats.pendingDownloads}`,
        ].join('\n'),
      ),
    );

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
          `操作回饋模式：\`${s.actionReplyMode}\`（自刪 ${s.actionReplyDeleteSec}s）`,
          `操作紀錄頻道：${s.logChannelId ? `<#${s.logChannelId}>` : '未設定'}（${s.logEnabled ? '開啟' : '關閉'}）`,
        ].join('\n'),
      ),
    )
    .addSeparatorComponents(createDivider())
    .addTextDisplayComponents(
      createTextDisplay(
        [
          '**🎚️ 音訊與無人退房設定**',
          `預設音量：**${s.defaultVolume}%**`,
          `標準化音量 (EBU R128)：**${s.normalizeVolume ? `開啟 (${s.normalizeTargetLufs} LUFS)` : '關閉'}**`,
          `無人自動退出時間：**${s.emptyChannelTimeoutSec === 0 ? '永不退出' : `${s.emptyChannelTimeoutSec} 秒`}**`,
          `有人回房自動續播：**${s.autoResumeOnRejoin ? '開啟' : '關閉'}**`,
          `DJ 身分組：${s.djRoleId ? `<@&${s.djRoleId}>` : '無限制'}`,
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
