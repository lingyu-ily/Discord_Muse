import {
  ContainerBuilder,
  MessageFlags,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
} from 'discord.js';
import { truncate } from '../utils/format.js';

export const V2_COLORS = {
  primary: 0x6366f1,
  purple: 0x8b5cf6,
  success: 0x10b981,
  warning: 0xf59e0b,
  danger: 0xef4444,
  idle: 0x334155,
  discord: 0x5865f2,
} as const;

export type V2NoticeTone = 'info' | 'success' | 'warning' | 'error' | 'idle';

export interface V2MessagePayload {
  components: ContainerBuilder[];
  flags: MessageFlags.IsComponentsV2;
}

export interface V2EphemeralPayload {
  components: ContainerBuilder[];
  flags: [MessageFlags.Ephemeral, MessageFlags.IsComponentsV2];
}

const TONE_COLORS: Record<V2NoticeTone, number> = {
  info: V2_COLORS.primary,
  success: V2_COLORS.success,
  warning: V2_COLORS.warning,
  error: V2_COLORS.danger,
  idle: V2_COLORS.idle,
};

export function inferNoticeTone(message: string): V2NoticeTone {
  const trimmed = message.trimStart();
  if (trimmed.startsWith('❌')) return 'error';
  if (trimmed.startsWith('⚠️')) return 'warning';
  if (trimmed.startsWith('✅')) return 'success';
  if (trimmed.startsWith('⏹️') || trimmed.startsWith('👋')) return 'idle';
  return 'info';
}

export function isValidHttpUrl(url?: string | null): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function formatMarkdownLink(label: string, url: string): string {
  const safeLabel = label.replace(/[\\\[\]]/g, '\\$&');
  if (!isValidHttpUrl(url)) return safeLabel;
  return `[${safeLabel}](<${url}>)`;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const emoji = /\p{Emoji_Presentation}|\p{Emoji}\uFE0F|[#*0-9]\u20E3/u;

export function formatTrackLink(rawTitle: string, url: string, maxLen: number): string {
  // Remove the entire grapheme, including any joiners, modifiers, or flag tags.
  let text = '';
  for (const { segment } of graphemes.segment(rawTitle)) {
    if (!emoji.test(segment)) text += segment;
  }
  const title = text.trim() || '未命名曲目';
  if (title.length <= maxLen) return formatMarkdownLink(title, url);

  const cut = maxLen - 1; // Reserve the last character for the ellipsis.
  let visible = title.slice(0, cut);
  const openings: number[] = [];
  for (let i = 0; i < title.length; i++) {
    if (i >= cut && openings.length === 0) break;
    if (title[i] === '[') {
      openings.push(i);
    } else if (title[i] === ']') {
      const opening = openings.pop();
      if (opening !== undefined && opening < cut && i >= cut) {
        // Crossing pairs close from right to left, so earlier indices stay valid.
        visible = opening === visible.length - 1
          ? visible.slice(0, opening).trimEnd()
          : visible.slice(0, opening) + visible.slice(opening + 1);
      }
    }
  }
  return formatMarkdownLink(visible + '…', url);
}

export function createTextDisplay(content: string, maxLen = 3800): TextDisplayBuilder {
  const normalized = content.trim().length > 0 ? content : '\u200B';
  return new TextDisplayBuilder().setContent(truncate(normalized, maxLen));
}

export function createDivider(
  divider = true,
  spacing: SeparatorSpacingSize = SeparatorSpacingSize.Small,
): SeparatorBuilder {
  return new SeparatorBuilder().setDivider(divider).setSpacing(spacing);
}

export function toV2Payload(container: ContainerBuilder): V2MessagePayload {
  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
  };
}

export function toEphemeralV2(payload: V2MessagePayload): V2EphemeralPayload {
  return {
    components: payload.components,
    flags: [MessageFlags.Ephemeral, MessageFlags.IsComponentsV2],
  };
}

export function buildV2NoticePayload(
  message: string,
  tone?: V2NoticeTone,
): V2MessagePayload {
  const resolvedTone = tone ?? inferNoticeTone(message);
  const container = new ContainerBuilder()
    .setAccentColor(TONE_COLORS[resolvedTone])
    .addTextDisplayComponents(createTextDisplay(message, 3900));

  return toV2Payload(container);
}
