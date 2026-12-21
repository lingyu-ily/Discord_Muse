import crypto from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  SectionBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  ThumbnailBuilder,
  type ButtonInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js';
import type { PlaylistEntry, PlaylistInspection, Track } from '../../types/music.js';
import type { ActionLogService } from '../../services/actionLogService.js';
import { formatDuration, truncate } from '../../utils/format.js';
import {
  V2_COLORS,
  createDivider,
  createTextDisplay,
  formatMarkdownLink,
  isValidHttpUrl,
  toV2Payload,
  type V2MessagePayload,
} from '../v2Components.js';

const PAGE_SIZE = 25;
const SESSION_TTL_MS = 10 * 60 * 1000;

export interface PlaylistPickerSession {
  id: string;
  guildId: string;
  userId: string;
  userName: string;
  voiceChannelId: string;
  playlist: PlaylistInspection;
  headerNotice?: string;
  target?: 'queue' | 'default_playlist';
  defaultPlaylistId?: string;
  createdAt: number;
}

export class PlaylistPickerStore {
  private readonly sessions = new Map<string, PlaylistPickerSession>();

  create(params: Omit<PlaylistPickerSession, 'id' | 'createdAt'>): PlaylistPickerSession {
    this.cleanupExpired();
    const session: PlaylistPickerSession = {
      ...params,
      id: crypto.randomBytes(6).toString('hex'),
      createdAt: Date.now(),
    };
    this.sessions.set(session.id, session);
    return session;
  }

  get(id: string): PlaylistPickerSession | null {
    this.cleanupExpired();
    return this.sessions.get(id) ?? null;
  }

  delete(id: string): void {
    this.sessions.delete(id);
  }

  private cleanupExpired(): void {
    const now = Date.now();
    for (const [id, sess] of this.sessions) {
      if (now - sess.createdAt > SESSION_TTL_MS) {
        this.sessions.delete(id);
      }
    }
  }
}

export function playlistEntriesToTracks(
  entries: PlaylistEntry[],
  requester: { id: string; name: string },
  source: string,
): Track[] {
  const now = Date.now();
  return entries.map((e) => ({
    id: crypto.randomUUID(),
    trackKey: e.trackKey,
    title: e.title,
    author: e.author,
    url: e.url,
    durationSec: e.durationSec,
    thumbnail: e.thumbnail,
    source,
    requesterId: requester.id,
    requesterName: requester.name,
    addedAt: now,
    cacheState: 'idle',
    cacheProgress: 0,
  }));
}

export function buildPlaylistPickerPayload(
  session: PlaylistPickerSession,
  requestedPage = 0,
  options: { headerNotice?: string } = {},
): V2MessagePayload {
  const { playlist } = session;
  const totalPages = Math.max(1, Math.ceil(playlist.entries.length / PAGE_SIZE));
  const page = Math.max(0, Math.min(totalPages - 1, requestedPage));
  const start = page * PAGE_SIZE;
  const pageEntries = playlist.entries.slice(start, start + PAGE_SIZE);

  const currentEntry =
    playlist.currentEntryIndex !== null ? playlist.entries[playlist.currentEntryIndex] : null;
  const headerNotice = options.headerNotice ?? session.headerNotice;

  const container = new ContainerBuilder().setAccentColor(V2_COLORS.purple);

  if (headerNotice) {
    container
      .addTextDisplayComponents(createTextDisplay(headerNotice))
      .addSeparatorComponents(createDivider(true));
  }

  const headerTitlePrefix =
    playlist.source === 'spotify'
      ? '### 🟢 偵測到 Spotify 播放清單 / 專輯：'
      : '### 📑 偵測到合輯 / 播放清單：';
  const bodyLines = [
    `${headerTitlePrefix}${formatMarkdownLink(truncate(playlist.title, 180), playlist.url)}`,
    `共解析到 **${playlist.entries.length}** 首曲目（目前第 **${page + 1} / ${totalPages}** 頁）。`,
    currentEntry
      ? `🔗 連結指向曲目：**#${currentEntry.index + 1} ${truncate(currentEntry.title, 70)}**`
      : null,
    '請從下方選單勾選要新增的曲目（支援複選），或點擊按鈕加入當前單曲 / 全部曲目。',
  ]
    .filter(Boolean)
    .join('\n');

  const bodyText = createTextDisplay(bodyLines);
  const previewThumb = currentEntry?.thumbnail ?? playlist.entries[0]?.thumbnail ?? null;

  if (isValidHttpUrl(previewThumb)) {
    const section = new SectionBuilder()
      .addTextDisplayComponents(bodyText)
      .setThumbnailAccessory(
        new ThumbnailBuilder()
          .setURL(previewThumb)
          .setDescription(truncate(playlist.title, 100)),
      );
    container.addSectionComponents(section);
  } else {
    container.addTextDisplayComponents(bodyText);
  }

  container.addSeparatorComponents(createDivider(true));

  const targetLabel = session.target === 'default_playlist' ? '預設播放清單' : '佇列';

  if (pageEntries.length > 0) {
    const select = new StringSelectMenuBuilder()
      .setCustomId(`plpick:select:${session.id}:${page}`)
      .setPlaceholder(`選擇要加入${targetLabel}的合輯曲目（可複選）...`)
      .setMinValues(1)
      .setMaxValues(pageEntries.length)
      .addOptions(
        pageEntries.map((entry) => {
          const isCurrent = playlist.currentEntryIndex === entry.index;
          return new StringSelectMenuOptionBuilder()
            .setLabel(truncate(`${isCurrent ? '★ ' : ''}#${entry.index + 1} ${entry.title}`, 98))
            .setDescription(truncate(`${entry.author} • ${formatDuration(entry.durationSec)}`, 98))
            .setValue(String(entry.index));
        }),
      );
    container.addActionRowComponents(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select),
    );
  }

  const buttons: ButtonBuilder[] = [];
  if (currentEntry) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`plpick:current:${session.id}:${page}`)
        .setLabel('🎵 只加入這首')
        .setStyle(ButtonStyle.Success),
    );
  }
  buttons.push(
    new ButtonBuilder()
      .setCustomId(`plpick:all:${session.id}:${page}`)
      .setLabel(`📥 加入全部 (${playlist.entries.length})`)
      .setStyle(ButtonStyle.Primary),
  );
  if (totalPages > 1) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`plpick:prev:${session.id}:${Math.max(0, page - 1)}`)
        .setLabel('◀️')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page <= 0),
      new ButtonBuilder()
        .setCustomId(`plpick:next:${session.id}:${Math.min(totalPages - 1, page + 1)}`)
        .setLabel('▶️')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page >= totalPages - 1),
    );
  }
  buttons.push(
    new ButtonBuilder()
      .setCustomId(`plpick:cancel:${session.id}:${page}`)
      .setLabel('❌ 取消')
      .setStyle(ButtonStyle.Danger),
  );

  container
    .addActionRowComponents(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(0, 5)))
    .addTextDisplayComponents(
      createTextDisplay('-# 選單將於 10 分鐘後失效 • 新增後會自動於背景預先緩存'),
    );

  return toV2Payload(container);
}

export async function handlePlaylistPickerInteraction(
  interaction: ButtonInteraction | StringSelectMenuInteraction,
  store: PlaylistPickerStore,
  actionLogs: ActionLogService,
  onConfirmEntries: (
    session: PlaylistPickerSession,
    entries: PlaylistEntry[],
    interaction: ButtonInteraction | StringSelectMenuInteraction,
  ) => Promise<boolean | void>,
  onCancel?: (
    session: PlaylistPickerSession,
    interaction: ButtonInteraction | StringSelectMenuInteraction,
  ) => Promise<void> | void,
): Promise<boolean> {
  if (!interaction.customId.startsWith('plpick:')) return false;

  const [, action, sessionId, pageStr] = interaction.customId.split(':');
  const session = store.get(sessionId);

  if (!session) {
    await actionLogs.replyNotice(interaction, '⚠️ 此合輯選擇選單已過期，請重新貼上連結。', 'warning');
    return true;
  }

  if (interaction.user.id !== session.userId) {
    await actionLogs.replyNotice(interaction, '⚠️ 只有發起此點歌的使用者可以操作這份合輯選單。', 'warning');
    return true;
  }

  if (action === 'cancel') {
    store.delete(session.id);
    await actionLogs.updateNotice(interaction, '❌ 已取消加入合輯。', 'idle');
    await onCancel?.(session, interaction);
    return true;
  }

  if ((action === 'prev' || action === 'next' || action === 'page') && interaction.isButton()) {
    const nextPage = Math.max(0, Number.parseInt(pageStr ?? '0', 10) || 0);
    await interaction.update(buildPlaylistPickerPayload(session, nextPage));
    return true;
  }

  let chosen: PlaylistEntry[] = [];
  if (action === 'current') {
    if (session.playlist.currentEntryIndex !== null) {
      const entry = session.playlist.entries[session.playlist.currentEntryIndex];
      if (entry) chosen = [entry];
    }
  } else if (action === 'all') {
    chosen = session.playlist.entries;
  } else if (action === 'select' && interaction.isStringSelectMenu()) {
    const indices = interaction.values
      .map((v) => Number.parseInt(v, 10))
      .filter((n) => Number.isInteger(n) && n >= 0 && n < session.playlist.entries.length)
      .sort((a, b) => a - b);
    chosen = indices.map((i) => session.playlist.entries[i]);
  }

  if (chosen.length === 0) {
    await actionLogs.replyNotice(interaction, '⚠️ 未選取任何有效曲目。', 'warning');
    return true;
  }

  const confirmed = await onConfirmEntries(session, chosen, interaction);
  if (confirmed !== false) {
    store.delete(session.id);
  }
  return true;
}
