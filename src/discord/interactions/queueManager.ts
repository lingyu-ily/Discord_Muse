import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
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
  buildV2NoticePayload,
  createDivider,
  createTextDisplay,
  formatMarkdownLink,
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
): V2MessagePayload {
  const player = players.getOrCreate(guildId);
  const snap = player.getSnapshot();
  const queue = snap.queue;
  const totalPages = Math.max(1, Math.ceil(queue.length / PAGE_SIZE));
  const page = Math.max(0, Math.min(totalPages - 1, requestedPage));
  const start = page * PAGE_SIZE;
  const pageItems = queue.slice(start, start + PAGE_SIZE);

  const headerLines = [
    `### 🗂️ 佇列管理 — 共 ${queue.length} 首`,
    notice ? `> ${notice}` : null,
    snap.currentTrack
      ? `**正在播放**：${formatMarkdownLink(truncate(snap.currentTrack.title, 70), snap.currentTrack.url)} \`[${formatDuration(snap.currentTrack.durationSec)}]\``
      : '**正在播放**：無',
    queue.length > 0
      ? `從下方選單勾選一或多首曲目，即可**立即從佇列中移除**（第 ${page + 1} / ${totalPages} 頁）。`
      : '目前佇列中沒有待播曲目。',
  ]
    .filter(Boolean)
    .join('\n');

  const container = new ContainerBuilder()
    .setAccentColor(V2_COLORS.primary)
    .addTextDisplayComponents(createTextDisplay(headerLines))
    .addSeparatorComponents(createDivider(true));

  if (pageItems.length > 0) {
    const select = new StringSelectMenuBuilder()
      .setCustomId(`qmgr:remove:${page}`)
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
      .setCustomId(`qmgr:prev:${Math.max(0, page - 1)}`)
      .setLabel('◀️ 上一頁')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page <= 0),
    new ButtonBuilder()
      .setCustomId(`qmgr:refresh:${page}`)
      .setLabel('🔄 重新整理')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`qmgr:next:${Math.min(totalPages - 1, page + 1)}`)
      .setLabel('下一頁 ▶️')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page >= totalPages - 1),
    new ButtonBuilder()
      .setCustomId(`qmgr:shuffle:${page}`)
      .setLabel('🔀 打亂')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(queue.length < 2),
    new ButtonBuilder()
      .setCustomId(`qmgr:clear:${page}`)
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

  const [, action, pageStr] = interaction.customId.split(':');
  const page = Math.max(0, Number.parseInt(pageStr ?? '0', 10) || 0);
  const player = players.getOrCreate(interaction.guildId);

  if (interaction.isStringSelectMenu() && action === 'remove') {
    const denyReason = checkActionAllowed?.(interaction) ?? null;
    if (denyReason) {
      await interaction.reply(toEphemeralV2(buildV2NoticePayload(denyReason, 'warning')));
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
    );
    await interaction.update(payload);
    return true;
  }

  if (interaction.isButton()) {
    if (action === 'prev' || action === 'next' || action === 'page' || action === 'refresh') {
      const payload = buildEphemeralQueueManagerPayload(players, interaction.guildId, page);
      await interaction.update(payload);
      return true;
    }

    if (action === 'shuffle') {
      const denyReason = checkActionAllowed?.(interaction) ?? null;
      if (denyReason) {
        await interaction.reply(toEphemeralV2(buildV2NoticePayload(denyReason, 'warning')));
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
      );
      await interaction.update(payload);
      return true;
    }

    if (action === 'clear') {
      const denyReason = checkActionAllowed?.(interaction) ?? null;
      if (denyReason) {
        await interaction.reply(toEphemeralV2(buildV2NoticePayload(denyReason, 'warning')));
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
      );
      await interaction.update(payload);
      return true;
    }
  }

  return false;
}
