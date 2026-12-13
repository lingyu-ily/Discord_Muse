import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  escapeMarkdown,
  ContainerBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js';
import type { PlayerManager } from '../../audio/playerManager.js';
import type { ActionLogService } from '../../services/actionLogService.js';
import { formatDuration, truncate } from '../../utils/format.js';
import {
  V2_COLORS,
  createDivider,
  createTextDisplay,
  formatTrackLink,
  toEphemeralV2,
  toV2Payload,
  type V2MessagePayload,
} from '../v2Components.js';

const PAGE_SIZE = 25;

export function buildEphemeralQueueManagerPayload(
  players: PlayerManager,
  guildId: string,
  requestedPage = 0,
  notice?: string,
  requestedPlaylistPage?: number,
): V2MessagePayload {
  const player = players.getOrCreate(guildId);
  const snap = player.getSnapshot();
  const queue = snap.queue;
  const totalPages = Math.max(1, Math.ceil(queue.length / PAGE_SIZE));
  const page = Math.max(0, Math.min(totalPages - 1, requestedPage));
  const start = page * PAGE_SIZE;
  const pageItems = queue.slice(start, start + PAGE_SIZE);

  const playlists = player.listDefaultPlaylists();
  const playlistPages = Math.ceil(playlists.length / PAGE_SIZE);
  const activeIndex = playlists.findIndex((p) => p.id === snap.activeDefaultPlaylistId);
  const playlistPage = Math.max(0, Math.min(playlistPages - 1,
    requestedPlaylistPage ?? Math.floor(activeIndex / PAGE_SIZE)));
  const playlistStart = playlistPage * PAGE_SIZE;
  const pageSuffix = playlistPages > 1 ? `:${playlistPage}` : '';

  const headerLines = [
    `### 🗂️ 佇列管理 — 共 ${queue.length} 首`,
    notice ? `> ${notice}` : null,
    snap.currentTrack
      ? `**正在播放**：${formatTrackLink(snap.currentTrack.title, snap.currentTrack.url, 70)} \`[${formatDuration(snap.currentTrack.durationSec)}]\``
      : '**正在播放**：無',
  ]
    .filter(Boolean)
    .join('\n');

  const container = new ContainerBuilder()
    .setAccentColor(V2_COLORS.primary)
    .addTextDisplayComponents(createTextDisplay(headerLines))
    .addSeparatorComponents(createDivider(true));

  const playlistSelect = new StringSelectMenuBuilder()
    .setCustomId(`qmgr:playlist:${page}${pageSuffix}`)
    .setPlaceholder('選擇伺服器的預設歌單')
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(playlists.slice(playlistStart, playlistStart + PAGE_SIZE).map((p) =>
      new StringSelectMenuOptionBuilder()
        .setLabel(`${p.name}（${p.trackCount} 首）`)
        .setValue(p.id)
        .setDefault(p.id === snap.activeDefaultPlaylistId),
    ));

  container
    .addTextDisplayComponents(createTextDisplay(
      `**📻 預設歌單**　使用中：${escapeMarkdown(snap.activeDefaultPlaylistName)}（${snap.defaultPlaylistCount} 首）` +
      (playlistPages > 1 ? `　歌單第 ${playlistPage + 1} / ${playlistPages} 頁` : '') +
      '\n-# 全伺服器共用。切換後保留目前歌曲及待播佇列。'))
    .addActionRowComponents(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(playlistSelect));

  if (playlistPages > 1) {
    container.addActionRowComponents(new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`qmgr:playlistPrev:${page}:${Math.max(0, playlistPage - 1)}`)
        .setLabel('◀️ 歌單上一頁').setStyle(ButtonStyle.Secondary).setDisabled(playlistPage === 0),
      new ButtonBuilder()
        .setCustomId(`qmgr:playlistNext:${page}:${Math.min(playlistPages - 1, playlistPage + 1)}`)
        .setLabel('歌單下一頁 ▶️').setStyle(ButtonStyle.Secondary).setDisabled(playlistPage === playlistPages - 1),
    ));
  }

  container.addSeparatorComponents(createDivider(true)).addTextDisplayComponents(createTextDisplay(
    queue.length > 0
      ? `勾選下方曲目即可**立即從佇列中移除**（第 ${page + 1} / ${totalPages} 頁）。`
      : '目前佇列中沒有待播曲目。',
  ));

  if (pageItems.length > 0) {
    const select = new StringSelectMenuBuilder()
      .setCustomId(`qmgr:remove:${page}${pageSuffix}`)
      .setPlaceholder('選擇要從佇列移除的曲目（可複選）...')
      .setMinValues(1)
      .setMaxValues(pageItems.length)
      .addOptions(
        pageItems.map((track, idx) => {
          const globalNum = start + idx + 1;
          const cacheIcon = track.cacheState === 'cached' ? '💾' : '🎵';
          return new StringSelectMenuOptionBuilder()
            .setLabel(truncate(`#${globalNum} ${track.title}`, 98))
            .setDescription(
              truncate(
                `${cacheIcon} ${track.author} • ${formatDuration(track.durationSec)} • ${track.requesterName}`,
                98,
              ),
            )
            .setValue(track.id);
        }),
      );

    container.addActionRowComponents(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select),
    );
  }

  const navRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`qmgr:prev:${Math.max(0, page - 1)}${pageSuffix}`)
      .setLabel('◀️ 上一頁')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page <= 0),
    new ButtonBuilder()
      .setCustomId(`qmgr:refresh:${page}${pageSuffix}`)
      .setLabel('🔄 重新整理')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`qmgr:next:${Math.min(totalPages - 1, page + 1)}${pageSuffix}`)
      .setLabel('下一頁 ▶️')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page >= totalPages - 1),
    new ButtonBuilder()
      .setCustomId(`qmgr:shuffle:${page}${pageSuffix}`)
      .setLabel('🔀 打亂')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(queue.length < 2),
    new ButtonBuilder()
      .setCustomId(`qmgr:clear:${page}${pageSuffix}`)
      .setLabel('🗑️ 清空佇列')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(queue.length === 0),
  );

  const updatedUnix = Math.floor(Date.now() / 1000);
  container
    .addActionRowComponents(navRow)
    .addTextDisplayComponents(createTextDisplay(`-# 更新於 <t:${updatedUnix}:T>`));

  return toV2Payload(container);
}

export async function openEphemeralQueueManager(
  interaction: ButtonInteraction | ChatInputCommandInteraction,
  players: PlayerManager,
): Promise<void> {
  if (!interaction.guildId) return;
  const payload = buildEphemeralQueueManagerPayload(players, interaction.guildId, 0);
  await interaction.reply(toEphemeralV2(payload));
}

export async function handleQueueManagerInteraction(
  interaction: ButtonInteraction | StringSelectMenuInteraction,
  players: PlayerManager,
  actionLogs: ActionLogService,
  checkActionAllowed?: (
    interaction: ButtonInteraction | StringSelectMenuInteraction,
  ) => string | null,
): Promise<boolean> {
  if (!interaction.guildId) return false;
  if (!interaction.customId.startsWith('qmgr:')) return false;

  const [, action, pageStr, playlistPageStr] = interaction.customId.split(':');
  const playlistPage = playlistPageStr ? Number.parseInt(playlistPageStr, 10) || 0 : undefined;
  const page = Math.max(0, Number.parseInt(pageStr ?? '0', 10) || 0);
  const player = players.getOrCreate(interaction.guildId);

  if (interaction.isStringSelectMenu() && action === 'playlist') {
    const denyReason = checkActionAllowed?.(interaction);
    if (denyReason) {
      await actionLogs.replyNotice(interaction, denyReason, 'warning');
      return true;
    }
    const target = player.listDefaultPlaylists().find((p) => p.id === interaction.values[0]);
    let notice = '⚠️ 找不到這份歌單，已重新整理。';
    if (target) {
      if (player.selectDefaultPlaylist(target.id)) {
        notice = `✅ 已切換至「${escapeMarkdown(target.name)}」。`;
        if (!target.trackCount) notice += '歌單目前沒有曲目。';
        await actionLogs.log({
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          actorName: interaction.user.displayName || interaction.user.username,
          source: 'discord',
          action: '切換預設歌單',
          details: `已選用「${target.name}」（${target.trackCount} 首）`,
        });
      } else {
        notice = '已在使用這份歌單。';
      }
    }
    await interaction.update(buildEphemeralQueueManagerPayload(players, interaction.guildId, page, notice));
    return true;
  }

  if (interaction.isStringSelectMenu() && action === 'remove') {
    const denyReason = checkActionAllowed?.(interaction) ?? null;
    if (denyReason) {
      await actionLogs.replyNotice(interaction, denyReason, 'warning');
      return true;
    }
    const removed = player.removeTracksByIds(interaction.values);
    const summary =
      removed.length > 0
        ? `已移除 ${removed.length} 首曲目：${removed
            .slice(0, 3)
            .map((t) => `「${truncate(t.title, 35)}」`)
            .join('、')}${removed.length > 3 ? ' 等' : ''}`
        : '所選曲目已不在佇列中。';

    if (removed.length > 0) {
      await actionLogs.log({
        guildId: interaction.guildId,
        actorId: interaction.user.id,
        actorName: interaction.user.displayName || interaction.user.username,
        source: 'discord',
        action: '從佇列移除曲目',
        details: summary,
      });
    }

    const payload = buildEphemeralQueueManagerPayload(
      players,
      interaction.guildId,
      page,
      `✅ ${summary}`,
      playlistPage,
    );
    await interaction.update(payload);
    return true;
  }

  if (interaction.isButton()) {
    if (['prev', 'next', 'page', 'refresh', 'playlistPrev', 'playlistNext'].includes(action)) {
      const payload = buildEphemeralQueueManagerPayload(players, interaction.guildId, page, undefined, playlistPage);
      await interaction.update(payload);
      return true;
    }

    if (action === 'shuffle') {
      const denyReason = checkActionAllowed?.(interaction) ?? null;
      if (denyReason) {
        await actionLogs.replyNotice(interaction, denyReason, 'warning');
        return true;
      }
      const count = player.shuffleQueue();
      await actionLogs.log({
        guildId: interaction.guildId,
        actorId: interaction.user.id,
        actorName: interaction.user.displayName || interaction.user.username,
        source: 'discord',
        action: '打亂佇列',
        details: `已隨機重新排序 ${count} 首待播曲目`,
      });
      const payload = buildEphemeralQueueManagerPayload(
        players,
        interaction.guildId,
        0,
        `🔀 已打亂 ${count} 首待播曲目`,
        playlistPage,
      );
      await interaction.update(payload);
      return true;
    }

    if (action === 'clear') {
      const denyReason = checkActionAllowed?.(interaction) ?? null;
      if (denyReason) {
        await actionLogs.replyNotice(interaction, denyReason, 'warning');
        return true;
      }
      const count = player.clearQueue();
      await actionLogs.log({
        guildId: interaction.guildId,
        actorId: interaction.user.id,
        actorName: interaction.user.displayName || interaction.user.username,
        source: 'discord',
        action: '清空佇列',
        details: `已清空 ${count} 首待播曲目`,
      });
      const payload = buildEphemeralQueueManagerPayload(
        players,
        interaction.guildId,
        0,
        `🗑️ 已清空 ${count} 首待播曲目`,
        playlistPage,
      );
      await interaction.update(payload);
      return true;
    }
  }

  return false;
}
