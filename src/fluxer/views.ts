import { EmbedBuilder } from '@fluxerjs/core';
import type {
  ActionLogEntry,
  DefaultPlaylistSummary,
  DefaultPlaylistTrack,
  GuildPlayerSnapshot,
  GuildSettings,
  PlaylistEntry,
  PlaylistInspection,
  SpotifyCacheStats,
} from '../types/music.js';
import { buildProgressBar, formatBytes, formatDuration, truncate } from '../utils/format.js';

const COLOR_PRIMARY = 0x06b6d4;
const COLOR_SUCCESS = 0x22c55e;
const COLOR_WARN = 0xf59e0b;
const COLOR_ERROR = 0xef4444;
const COLOR_MUTED = 0x64748b;

const LOOP_LABELS = {
  off: '關閉',
  track: '單曲循環',
  queue: '佇列循環',
} as const;

const SOURCE_MODE_LABELS = {
  youtube: 'YouTube 模式',
  spotify: 'Spotify 模式',
  dual: '雙模式（YouTube + Spotify）',
} as const;

export function buildFluxerNoticeEmbed(
  message: string,
  tone: 'info' | 'success' | 'warn' | 'error' = 'info',
): EmbedBuilder {
  const color =
    tone === 'success'
      ? COLOR_SUCCESS
      : tone === 'warn'
        ? COLOR_WARN
        : tone === 'error'
          ? COLOR_ERROR
          : COLOR_PRIMARY;
  return new EmbedBuilder().setDescription(message).setColor(color);
}

export function buildFluxerNowPlayingEmbed(snap: GuildPlayerSnapshot): EmbedBuilder {
  const track = snap.currentTrack;
  if (!track) {
    return buildFluxerNoticeEmbed('⏹️ 目前沒有正在播放的曲目。', 'info');
  }

  const bar = buildProgressBar(snap.positionSec, track.durationSec, 16);
  const statusText =
    snap.status === 'paused'
      ? snap.pausedByEmptyChannel
        ? '⏸️ 已暫停（頻道無人）'
        : '⏸️ 已暫停'
      : snap.status === 'buffering'
        ? '⏳ 緩衝中'
        : '🎵 正在播放';

  const embed = new EmbedBuilder()
    .setColor(snap.status === 'paused' ? COLOR_WARN : COLOR_PRIMARY)
    .setTitle(statusText)
    .setDescription(
      `**[${truncate(track.title, 90)}](${track.url})**\n` +
        `${track.author} • 點歌者：${track.requesterName}\n\n` +
        `\`${bar}\` **${formatDuration(snap.positionSec)} / ${formatDuration(track.durationSec)}**`,
    )
    .addFields(
      { name: '🔊 音量', value: `${snap.volume}%`, inline: true },
      { name: '🔁 循環', value: LOOP_LABELS[snap.loopMode], inline: true },
      { name: '🎼 音源模式', value: SOURCE_MODE_LABELS[snap.playbackSourceMode], inline: true },
    )
    .setFooter({
      text: `待播佇列：${snap.queue.length} 首${snap.voiceChannelName ? ` • 頻道：${snap.voiceChannelName}` : ''}`,
    });

  if (track.thumbnail) {
    embed.setThumbnail(track.thumbnail);
  }
  return embed;
}

export function buildFluxerQueueEmbed(snap: GuildPlayerSnapshot, page = 1): EmbedBuilder {
  const pageSize = 10;
  const totalPages = Math.max(1, Math.ceil(snap.queue.length / pageSize));
  const safePage = Math.max(1, Math.min(totalPages, page));
  const start = (safePage - 1) * pageSize;
  const slice = snap.queue.slice(start, start + pageSize);

  const lines: string[] = [];
  if (snap.currentTrack) {
    lines.push(
      `**正在播放**：[${truncate(snap.currentTrack.title, 70)}](${snap.currentTrack.url}) \`[${formatDuration(snap.positionSec)}/${formatDuration(snap.currentTrack.durationSec)}]\``,
    );
  } else {
    lines.push('**正在播放**：無');
  }

  lines.push('');
  if (slice.length === 0) {
    lines.push('待播佇列目前為空。');
  } else {
    lines.push('**待播清單**');
    slice.forEach((t, idx) => {
      lines.push(
        `\`${start + idx + 1}.\` [${truncate(t.title, 60)}](${t.url}) \`[${formatDuration(t.durationSec)}]\` — ${t.requesterName}`,
      );
    });
  }

  const totalSec = snap.queue.reduce((acc, t) => acc + (t.durationSec || 0), 0);
  return new EmbedBuilder()
    .setColor(COLOR_PRIMARY)
    .setTitle(`📋 播放佇列（共 ${snap.queue.length} 首）`)
    .setDescription(lines.join('\n'))
    .setFooter({
      text: `第 ${safePage}/${totalPages} 頁 • 佇列總時長 ${formatDuration(totalSec)} • 循環：${LOOP_LABELS[snap.loopMode]}`,
    });
}

export function buildFluxerSearchPickerEmbed(
  query: string,
  entries: PlaylistEntry[],
  source: 'youtube' | 'spotify',
): EmbedBuilder {
  const lines = entries.slice(0, 10).map((e, i) => {
    return `\`${i + 1}.\` **${truncate(e.title, 65)}** — ${truncate(e.author, 28)} \`[${formatDuration(e.durationSec)}]\``;
  });

  return new EmbedBuilder()
    .setColor(source === 'spotify' ? 0x1db954 : COLOR_PRIMARY)
    .setTitle(`🔎 ${source === 'spotify' ? 'Spotify' : 'YouTube'} 搜尋結果：「${truncate(query, 45)}」`)
    .setDescription(
      `${lines.join('\n')}\n\n` +
        '請在 **2 分鐘內**直接回覆數字編號（例如 `1`）加入佇列，或回覆 `cancel` 取消。',
    );
}

export function buildFluxerPlaylistPickerEmbed(
  playlist: PlaylistInspection,
  requesterMention: string,
): EmbedBuilder {
  const shown = playlist.entries.slice(0, 15);
  const lines = shown.map((e, i) => {
    const marker = playlist.currentEntryIndex === i ? ' 👈 目前連結' : '';
    return `\`${i + 1}.\` **${truncate(e.title, 58)}** \`[${formatDuration(e.durationSec)}]\`${marker}`;
  });
  if (playlist.entries.length > shown.length) {
    lines.push(`… 另有 ${playlist.entries.length - shown.length} 首（總計 ${playlist.totalCount} 首）`);
  }

  const hintParts: string[] = [];
  if (playlist.currentEntryIndex !== null) {
    hintParts.push('`only`（只加目前這首）');
  }
  hintParts.push('`all`（加入全部）');
  hintParts.push('`1,3,5` 或 `1-5`（指定曲目）');
  hintParts.push('`cancel`（取消）');

  return new EmbedBuilder()
    .setColor(COLOR_PRIMARY)
    .setTitle(`📚 合輯 / 播放清單：${truncate(playlist.title, 70)}`)
    .setDescription(
      `${requesterMention} 偵測到播放清單（共 **${playlist.totalCount}** 首）：\n\n` +
        `${lines.join('\n')}\n\n` +
        `請於 **2 分鐘內**直接回覆：${hintParts.join(' / ')}`,
    );
}

export function buildFluxerDefaultPlaylistEmbed(
  settings: GuildSettings,
  activePlaylist: DefaultPlaylistSummary,
  allPlaylists: DefaultPlaylistSummary[],
  tracks: DefaultPlaylistTrack[],
  page = 1,
): EmbedBuilder {
  const pageSize = 10;
  const totalPages = Math.max(1, Math.ceil(tracks.length / pageSize));
  const safePage = Math.max(1, Math.min(totalPages, page));
  const start = (safePage - 1) * pageSize;
  const slice = tracks.slice(start, start + pageSize);

  const lines: string[] = [
    `狀態：**${settings.defaultPlaylistEnabled ? '開啟' : '關閉'}** • 順序：**${settings.defaultPlaylistMode === 'shuffle' ? '隨機' : '依序'}** • 點歌插播：**${settings.defaultPlaylistInterruptOnRequest ? '是' : '否'}**`,
    `目前歌單：**${activePlaylist.name}**（${tracks.length} 首）｜所有歌單：${allPlaylists.map((p) => (p.id === activePlaylist.id ? `**${p.name}**(${p.trackCount})` : `${p.name}(${p.trackCount})`)).join('、')}`,
    '',
  ];

  if (slice.length === 0) {
    lines.push('此歌單目前沒有曲目。');
  } else {
    slice.forEach((t, idx) => {
      lines.push(
        `\`${start + idx + 1}.\` [${truncate(t.title, 58)}](${t.url}) \`[${formatDuration(t.durationSec)}]\``,
      );
    });
  }

  return new EmbedBuilder()
    .setColor(COLOR_PRIMARY)
    .setTitle('🎶 預設播放清單')
    .setDescription(lines.join('\n'))
    .setFooter({ text: `第 ${safePage}/${totalPages} 頁` });
}

export function buildFluxerSettingsEmbed(settings: GuildSettings, prefix: string): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(COLOR_PRIMARY)
    .setTitle('⚙️ Fluxer 伺服器設定')
    .addFields(
      {
        name: '播放與音訊',
        value: [
          `音源模式：**${SOURCE_MODE_LABELS[settings.playbackSourceMode]}**`,
          `預設音量：**${settings.defaultVolume}%**`,
          `標準化音量：**${settings.normalizeVolume ? `開啟 (${settings.normalizeTargetLufs} LUFS)` : '關閉'}**`,
          `佇列上限：**${settings.maxQueueSize} 首**`,
        ].join('\n'),
        inline: false,
      },
      {
        name: '控制頻道與互動',
        value: [
          `控制頻道：${settings.controlChannelId ? `<#${settings.controlChannelId}>` : '未設定'}`,
          `直接貼連結點歌：**${settings.controlChannelDirectRequest ? '開啟' : '關閉'}**`,
          `回覆模式：**${settings.actionReplyMode === 'ephemeral' ? '自動刪除（Fluxer 無私人訊息）' : settings.actionReplyMode}**（${settings.actionReplyDeleteSec}s）`,
          `紀錄頻道：${settings.logEnabled && settings.logChannelId ? `<#${settings.logChannelId}>` : '關閉'}`,
        ].join('\n'),
        inline: false,
      },
      {
        name: '權限與無人自動離開',
        value: [
          `DJ 身分組：${settings.djRoleId ? `<@&${settings.djRoleId}>` : '不限制'}`,
          `同語音頻道限制：**${settings.requireSameVoiceChannel ? '開啟' : '關閉'}**`,
          `無人自動退出：**${settings.emptyChannelTimeoutSec > 0 ? `${settings.emptyChannelTimeoutSec} 秒` : '關閉'}**（回歸續播：${settings.autoResumeOnRejoin ? '開' : '關'}）`,
        ].join('\n'),
        inline: false,
      },
    )
    .setFooter({
      text: `修改範例：${prefix}settings source dual | ${prefix}settings volume 80 | ${prefix}settings normalize on | ${prefix}web`,
    });
}

export function buildFluxerCacheEmbed(
  ytStats: {
    totalBytes: number;
    maxBytes: number;
    fileCount: number;
    activeDownloads: number;
    pendingDownloads: number;
  },
  spStats: SpotifyCacheStats,
): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(COLOR_PRIMARY)
    .setTitle('💾 音樂預先緩存狀態')
    .addFields(
      {
        name: 'YouTube 緩存',
        value: `已使用 **${formatBytes(ytStats.totalBytes)} / ${formatBytes(ytStats.maxBytes)}**（${ytStats.fileCount} 首）\n背景下載：${ytStats.activeDownloads} 進行中 / ${ytStats.pendingDownloads} 排隊中`,
        inline: false,
      },
      {
        name: 'Spotify 獨立緩存',
        value: `狀態：**${spStats.enabled ? '啟用' : '停用'}**\n已使用 **${formatBytes(spStats.totalBytes)} / ${formatBytes(spStats.maxBytes)}**（${spStats.fileCount} 首）\n背景下載：${spStats.activeDownloads} 進行中 / ${spStats.pendingDownloads} 排隊中`,
        inline: false,
      },
    );
}

export function buildFluxerHelpEmbed(prefix: string): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(COLOR_PRIMARY)
    .setTitle('🎵 Discord Muse（Fluxer 模式）指令指南')
    .setDescription(`目前指令前綴：\`${prefix}\`（也支援直接 \`@機器人 指令\` 呼叫）`)
    .addFields(
      {
        name: '▶️ 播放與點歌',
        value: [
          `\`${prefix}play <網址/關鍵字>\` (\`${prefix}p\`) — 點歌或解析合輯清單`,
          `\`${prefix}search <關鍵字>\` (\`${prefix}s\`) — 搜尋曲目並回覆數字選擇`,
          `\`${prefix}spotify <關鍵字/連結>\` (\`${prefix}sp\`) — Spotify 搜尋或點歌`,
          `\`${prefix}pause\` / \`${prefix}resume\` / \`${prefix}stop\` — 暫停、續播、停止`,
          `\`${prefix}skip [數量]\` (\`${prefix}sk\`) / \`${prefix}previous\` (\`${prefix}prev\`) — 切歌`,
          `\`${prefix}seek <秒數或 mm:ss>\` / \`${prefix}volume <0-150>\` (\`${prefix}vol\`)`,
          `\`${prefix}loop [off|track|queue]\` / \`${prefix}shuffle\` / \`${prefix}nowplaying\` (\`${prefix}np\`)`,
        ].join('\n'),
        inline: false,
      },
      {
        name: '📋 佇列與語音頻道',
        value: [
          `\`${prefix}queue [頁碼]\` (\`${prefix}q\`) / \`${prefix}remove <編號>\` (\`${prefix}rm\`)`,
          `\`${prefix}move <原位置> <目標位置>\` (\`${prefix}mv\`) / \`${prefix}clear\``,
          `\`${prefix}join\` / \`${prefix}leave\` (\`${prefix}dc\`) — 加入或離開語音頻道`,
          `\`${prefix}dp [view|add|remove|clear|play|use|list]\` — 管理預設播放清單`,
        ].join('\n'),
        inline: false,
      },
      {
        name: '⚙️ 控制面板與設定',
        value: [
          `\`${prefix}setup-channel\` (\`${prefix}setup\`) — 在目前頻道部署常駐 Embed 控制面板（含表情按鈕）`,
          `\`${prefix}settings [項目 值]\` (\`${prefix}config\`) — 檢視或快速調整伺服器設定`,
          `\`${prefix}cache [prune]\` — 檢視或清理緩存`,
          `\`${prefix}web\` — 取得本伺服器限時網頁控制台連結`,
        ].join('\n'),
        inline: false,
      },
    );
}

export function buildFluxerActionLogEmbed(entry: ActionLogEntry): EmbedBuilder {
  const sourceLabel =
    entry.source === 'fluxer'
      ? 'Fluxer'
      : entry.source === 'discord'
        ? 'Discord'
        : entry.source === 'web'
          ? '網頁後台'
          : '系統';
  const color =
    entry.source === 'fluxer'
      ? COLOR_PRIMARY
      : entry.source === 'web'
        ? COLOR_SUCCESS
        : entry.source === 'system'
          ? COLOR_WARN
          : COLOR_MUTED;

  return new EmbedBuilder()
    .setColor(color)
    .setTitle(`📝 ${entry.action}`)
    .setDescription(entry.details || '（無詳細說明）')
    .addFields(
      { name: '操作者', value: entry.actorName, inline: true },
      { name: '來源', value: sourceLabel, inline: true },
    )
    .setTimestamp(entry.createdAt);
}
