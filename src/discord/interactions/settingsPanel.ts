import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  type ButtonInteraction,
  type GuildMember,
} from 'discord.js';
import type { PlayerManager } from '../../audio/playerManager.js';
import type { AppConfig } from '../../config.js';
import type { AppDatabase } from '../../db/repositories.js';
import type { ActionLogService } from '../../services/actionLogService.js';
import type { GuildSettings, PlaybackSourceMode } from '../../types/music.js';
import { normalizePublicUrl, signMagicAccessToken } from '../../web/auth.js';
import type { ControlPanelManager } from '../panelManager.js';
import {
  V2_COLORS,
  createDivider,
  createTextDisplay,
  toEphemeralV2,
  toV2Payload,
  type V2MessagePayload,
} from '../v2Components.js';

export type QuickToggleSettingKey =
  | 'normalizeVolume'
  | 'pauseFadeEnabled'
  | 'trackFadeEnabled'
  | 'autoResumeOnRejoin'
  | 'defaultPlaylistEnabled'
  | 'defaultPlaylistInterruptOnRequest';

const TOGGLE_META: Record<
  QuickToggleSettingKey,
  {
    label: string;
    shortLabel: string;
    emoji: string;
    affectsNormalization?: boolean;
  }
> = {
  normalizeVolume: {
    label: '標準化音量 (EBU R128)',
    shortLabel: '標準化音量',
    emoji: '🎚️',
    affectsNormalization: true,
  },
  pauseFadeEnabled: {
    label: '暫停／繼續淡出淡入',
    shortLabel: '暫停淡出',
    emoji: '〰️',
  },
  trackFadeEnabled: {
    label: '接歌淡出淡入',
    shortLabel: '接歌淡出',
    emoji: '🌊',
  },
  autoResumeOnRejoin: {
    label: '回房自動繼續播放',
    shortLabel: '回房續播',
    emoji: '🔄',
  },
  defaultPlaylistEnabled: {
    label: '無歌曲時自動播放預設清單',
    shortLabel: '自動播放',
    emoji: '📻',
  },
  defaultPlaylistInterruptOnRequest: {
    label: '新點歌立即插播',
    shortLabel: '新點歌插播',
    emoji: '⚡',
  },
};

const SOURCE_MODE_ORDER: PlaybackSourceMode[] = ['youtube', 'spotify', 'dual'];
const SOURCE_MODE_META: Record<PlaybackSourceMode, { label: string; shortLabel: string; emoji: string }> = {
  youtube: { label: 'YouTube 模式（預設）', shortLabel: 'YouTube', emoji: '▶️' },
  spotify: { label: 'Spotify 模式（原生下載）', shortLabel: 'Spotify', emoji: '🟢' },
  dual: { label: '雙模式（YouTube + Spotify）', shortLabel: '雙模式', emoji: '🔀' },
};

function isQuickToggleKey(value: string | undefined): value is QuickToggleSettingKey {
  return Boolean(value && value in TOGGLE_META);
}

export interface EphemeralSettingsPanelOptions {
  settings: GuildSettings;
  defaultPlaylistCount: number;
  canAccessWeb: boolean;
  notice?: string;
  webLink?: {
    url: string;
    expiresAt: number;
  };
}

export function buildEphemeralSettingsPayload(
  options: EphemeralSettingsPanelOptions,
): V2MessagePayload {
  const { settings, defaultPlaylistCount, canAccessWeb, notice, webLink } = options;

  const headerLines = [
    '### ⚙️ 播放快速設定',
    notice ? `> ${notice}` : null,
    '點擊下方按鈕即可切換常用播放設定',
  ]
    .filter(Boolean)
    .join('\n');

  const trackFadeModeLabel =
    settings.trackFadeMode === 'crossfade' ? '重疊 Crossfade' : '依序淡出再淡入';
  const defaultModeLabel = settings.defaultPlaylistMode === 'sequential' ? '依序循環' : '隨機播放';

  const sourceModeMeta = SOURCE_MODE_META[settings.playbackSourceMode];
  const statusLines = [
    `${sourceModeMeta.emoji} **播放音源模式**：${sourceModeMeta.label}`,
    `${TOGGLE_META.normalizeVolume.emoji} **標準化音量**：${settings.normalizeVolume ? `開啟 (${settings.normalizeTargetLufs} LUFS)` : '關閉'}`,
    `${TOGGLE_META.pauseFadeEnabled.emoji} **暫停／繼續淡出淡入**：${settings.pauseFadeEnabled ? `開啟 (${settings.pauseFadeSec} 秒)` : '關閉'}`,
    `${TOGGLE_META.trackFadeEnabled.emoji} **接歌淡出淡入**：${settings.trackFadeEnabled ? `開啟 (${trackFadeModeLabel} • ${settings.trackFadeSec} 秒)` : '關閉'}`,
    `${TOGGLE_META.autoResumeOnRejoin.emoji} **回房自動繼續播放**：${settings.autoResumeOnRejoin ? '開啟' : '關閉'}`,
    `${TOGGLE_META.defaultPlaylistEnabled.emoji} **無歌曲時自動播放**：${settings.defaultPlaylistEnabled ? `開啟（${defaultModeLabel} • ${defaultPlaylistCount} 首）` : `關閉（${defaultPlaylistCount} 首）`}`,
    `${TOGGLE_META.defaultPlaylistInterruptOnRequest.emoji} **新點歌立即插播**：${settings.defaultPlaylistInterruptOnRequest ? '開啟（立即切歌）' : '關閉（等本首播完）'}`,
  ];

  if (webLink) {
    const expUnix = Math.floor(webLink.expiresAt / 1000);
    statusLines.push(
      `🌐 **限時網頁控制台**：有效至 <t:${expUnix}:T>（<t:${expUnix}:R>），僅限本人存取本伺服器，請勿轉傳連結。`,
    );
  }

  const makeToggleButton = (key: QuickToggleSettingKey) => {
    const meta = TOGGLE_META[key];
    const enabled = settings[key];
    return new ButtonBuilder()
      .setCustomId(`cfg:toggle:${key}`)
      .setEmoji(meta.emoji)
      .setLabel(`${meta.shortLabel}：${enabled ? '開' : '關'}`)
      .setStyle(enabled ? ButtonStyle.Success : ButtonStyle.Secondary);
  };

  const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    makeToggleButton('normalizeVolume'),
    makeToggleButton('pauseFadeEnabled'),
    makeToggleButton('trackFadeEnabled'),
  );

  const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    makeToggleButton('autoResumeOnRejoin'),
    makeToggleButton('defaultPlaylistEnabled'),
    makeToggleButton('defaultPlaylistInterruptOnRequest'),
  );

  const row3 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId('cfg:cycle:playbackSourceMode')
      .setEmoji(sourceModeMeta.emoji)
      .setLabel(`音源：${sourceModeMeta.shortLabel}`)
      .setStyle(settings.playbackSourceMode === 'youtube' ? ButtonStyle.Secondary : ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId('cfg:refresh')
      .setEmoji('🔄')
      .setLabel('重新整理')
      .setStyle(ButtonStyle.Secondary),
  );

  if (canAccessWeb) {
    row3.addComponents(
      new ButtonBuilder()
        .setCustomId('cfg:web_link')
        .setEmoji('🌐')
        .setLabel(webLink ? '重新產生後台連結' : `產生後台連結 (${settings.webAccessTtlMin}分)`)
        .setStyle(ButtonStyle.Primary),
    );
    if (webLink) {
      row3.addComponents(
        new ButtonBuilder()
          .setStyle(ButtonStyle.Link)
          .setEmoji('🔗')
          .setLabel('前往網頁控制台')
          .setURL(webLink.url),
      );
    }
  }

  const updatedUnix = Math.floor(Date.now() / 1000);
  const container = new ContainerBuilder()
    .setAccentColor(webLink ? V2_COLORS.success : V2_COLORS.primary)
    .addTextDisplayComponents(createTextDisplay(headerLines))
    .addSeparatorComponents(createDivider(true))
    .addTextDisplayComponents(createTextDisplay(statusLines.join('\n')))
    .addSeparatorComponents(createDivider(true))
    .addActionRowComponents(row1, row2, row3)
    .addTextDisplayComponents(
      createTextDisplay(`-# 更新於 <t:${updatedUnix}:T> • 進階設定請使用 /settings 或網頁控制台`),
    );

  return toV2Payload(container);
}

export interface SettingsPanelDeps {
  config: AppConfig;
  db: AppDatabase;
  players: PlayerManager;
  actionLogs: ActionLogService;
  panelManager: ControlPanelManager;
  checkPlaybackAccess: (interaction: ButtonInteraction) => string | null;
  checkWebAccess: (interaction: ButtonInteraction) => string | null;
}

export async function openEphemeralSettingsPanel(
  interaction: ButtonInteraction,
  deps: Pick<SettingsPanelDeps, 'db' | 'checkWebAccess'>,
): Promise<void> {
  if (!interaction.guildId) return;
  const guildId = interaction.guildId;
  const settings = deps.db.getGuildSettings(guildId);
  const defaultPlaylistCount = deps.db.listDefaultPlaylistTracks(guildId).length;
  const canAccessWeb = deps.checkWebAccess(interaction) === null;

  const payload = buildEphemeralSettingsPayload({
    settings,
    defaultPlaylistCount,
    canAccessWeb,
  });
  await interaction.reply(toEphemeralV2(payload));
}

export async function handleSettingsPanelInteraction(
  interaction: ButtonInteraction,
  deps: SettingsPanelDeps,
): Promise<boolean> {
  if (!interaction.guildId) return false;
  if (!interaction.customId.startsWith('cfg:')) return false;

  const guildId = interaction.guildId;
  const [, action, key] = interaction.customId.split(':');
  const canAccessWeb = deps.checkWebAccess(interaction) === null;

  if (action === 'refresh') {
    const settings = deps.db.getGuildSettings(guildId);
    const defaultPlaylistCount = deps.db.listDefaultPlaylistTracks(guildId).length;
    await interaction.update(
      buildEphemeralSettingsPayload({
        settings,
        defaultPlaylistCount,
        canAccessWeb,
      }),
    );
    return true;
  }

  if (action === 'cycle' && key === 'playbackSourceMode') {
    const denyReason = deps.checkPlaybackAccess(interaction);
    if (denyReason) {
      await deps.actionLogs.replyNotice(interaction, denyReason, 'warning');
      return true;
    }

    const current = deps.db.getGuildSettings(guildId);
    const nextIdx = (SOURCE_MODE_ORDER.indexOf(current.playbackSourceMode) + 1) % SOURCE_MODE_ORDER.length;
    const nextMode = SOURCE_MODE_ORDER[nextIdx];
    const updated = deps.db.updateGuildSettings(guildId, { playbackSourceMode: nextMode });
    const meta = SOURCE_MODE_META[nextMode];

    const player = deps.players.getOrCreate(guildId);
    player.onSettingsChanged(false);
    deps.panelManager.scheduleRefresh(guildId, 200);

    const actorName =
      (interaction.member as GuildMember | null)?.displayName || interaction.user.username;
    await deps.actionLogs.log({
      guildId,
      actorId: interaction.user.id,
      actorName,
      source: 'discord',
      action: '快速切換播放音源模式',
      details: `播放音源模式：${meta.label}`,
    });

    const defaultPlaylistCount = deps.db.listDefaultPlaylistTracks(guildId).length;
    await interaction.update(
      buildEphemeralSettingsPayload({
        settings: updated,
        defaultPlaylistCount,
        canAccessWeb,
        notice: `✅ 已切換為「${meta.label}」`,
      }),
    );
    return true;
  }

  if (action === 'toggle' && isQuickToggleKey(key)) {
    const denyReason = deps.checkPlaybackAccess(interaction);
    if (denyReason) {
      await deps.actionLogs.replyNotice(interaction, denyReason, 'warning');
      return true;
    }

    const current = deps.db.getGuildSettings(guildId);
    const nextValue = !current[key];
    const updated = deps.db.updateGuildSettings(guildId, { [key]: nextValue });
    const meta = TOGGLE_META[key];

    const player = deps.players.getOrCreate(guildId);
    player.onSettingsChanged(Boolean(meta.affectsNormalization));
    deps.panelManager.scheduleRefresh(guildId, 200);

    const actorName =
      (interaction.member as GuildMember | null)?.displayName || interaction.user.username;
    const stateText = nextValue ? '開啟' : '關閉';
    await deps.actionLogs.log({
      guildId,
      actorId: interaction.user.id,
      actorName,
      source: 'discord',
      action: '快速切換播放設定',
      details: `${meta.label}：${stateText}`,
    });

    const defaultPlaylistCount = deps.db.listDefaultPlaylistTracks(guildId).length;
    const extra = meta.affectsNormalization ? '（已套用至音訊管線）' : '';
    await interaction.update(
      buildEphemeralSettingsPayload({
        settings: updated,
        defaultPlaylistCount,
        canAccessWeb,
        notice: `✅ 已${stateText}「${meta.label}」${extra}`,
      }),
    );
    return true;
  }

  if (action === 'web_link') {
    const denyReason = deps.checkWebAccess(interaction);
    if (denyReason) {
      await deps.actionLogs.replyNotice(interaction, denyReason, 'warning');
      return true;
    }

    const settings = deps.db.getGuildSettings(guildId);
    const globalSettings = deps.db.getGlobalSettings();
    const defaultPlaylistCount = deps.db.listDefaultPlaylistTracks(guildId).length;
    const baseUrl =
      normalizePublicUrl(globalSettings.webPublicUrl) ??
      normalizePublicUrl(deps.config.webPublicUrl);

    if (!baseUrl) {
      await interaction.update(
        buildEphemeralSettingsPayload({
          settings,
          defaultPlaylistCount,
          canAccessWeb: true,
          notice:
            '⚠️ 尚未設定網頁公開網址 (`WEB_PUBLIC_URL`)，請管理員先於 `.env` 或網頁「全域設定」填寫對外網址。',
        }),
      );
      return true;
    }

    const ttlMin = Math.max(5, Math.min(1440, settings.webAccessTtlMin));
    const expiresAt = Date.now() + ttlMin * 60_000;
    const actorName =
      (interaction.member as GuildMember | null)?.displayName || interaction.user.username;
    const token = signMagicAccessToken(deps.config.webSessionSecret, {
      guildId,
      userId: interaction.user.id,
      username: actorName,
      expiresAt,
    });
    const magicUrl = `${baseUrl}/api/auth/magic?token=${encodeURIComponent(token)}`;

    await deps.actionLogs.log({
      guildId,
      actorId: interaction.user.id,
      actorName,
      source: 'discord',
      action: '產生限時網頁連結',
      details: `有效時間 ${ttlMin} 分鐘（僅限本伺服器）`,
    });

    const expUnix = Math.floor(expiresAt / 1000);
    await interaction.update(
      buildEphemeralSettingsPayload({
        settings,
        defaultPlaylistCount,
        canAccessWeb: true,
        notice: `✅ 已產生限時網頁連結（將於 <t:${expUnix}:R> 過期），請點擊下方「前往網頁控制台」免密登入！`,
        webLink: {
          url: magicUrl,
          expiresAt,
        },
      }),
    );
    return true;
  }

  return false;
}
