export interface ParsedFluxerCommand {
  command: string;
  rawCommand: string;
  argsText: string;
  args: string[];
  triggeredByMention: boolean;
}

const COMMAND_ALIASES: Record<string, string> = {
  p: 'play',
  play: 'play',
  s: 'search',
  search: 'search',
  sp: 'spotify',
  spotify: 'spotify',
  pause: 'pause',
  resume: 'resume',
  unpause: 'resume',
  sk: 'skip',
  next: 'skip',
  skip: 'skip',
  prev: 'previous',
  back: 'previous',
  previous: 'previous',
  stop: 'stop',
  seek: 'seek',
  v: 'volume',
  vol: 'volume',
  volume: 'volume',
  loop: 'loop',
  repeat: 'loop',
  shuffle: 'shuffle',
  np: 'nowplaying',
  nowplaying: 'nowplaying',
  q: 'queue',
  queue: 'queue',
  rm: 'remove',
  remove: 'remove',
  mv: 'move',
  move: 'move',
  clear: 'clear',
  join: 'join',
  dc: 'leave',
  disconnect: 'leave',
  leave: 'leave',
  dp: 'default-playlist',
  playlist: 'default-playlist',
  'default-playlist': 'default-playlist',
  setup: 'setup-channel',
  'setup-channel': 'setup-channel',
  config: 'settings',
  settings: 'settings',
  cache: 'cache',
  web: 'web',
  h: 'help',
  help: 'help',
};

export function normalizeFluxerCommandName(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return COMMAND_ALIASES[lower] ?? lower;
}

export function parseFluxerCommand(
  content: string,
  prefix: string,
  botUserId?: string | null,
): ParsedFluxerCommand | null {
  const trimmed = content.trim();
  if (!trimmed) return null;

  const safePrefix = prefix.trim() || '!';
  let body = '';
  let triggeredByMention = false;

  if (botUserId) {
    const mentionRegex = new RegExp(`^<@!?${botUserId}>(?:\\s+|$)`);
    const match = trimmed.match(mentionRegex);
    if (match) {
      body = trimmed.slice(match[0].length).trim();
      triggeredByMention = true;
    }
  }

  if (!triggeredByMention) {
    if (!trimmed.startsWith(safePrefix)) {
      return null;
    }
    body = trimmed.slice(safePrefix.length).trim();
  }

  if (!body) {
    if (triggeredByMention) {
      return {
        command: 'help',
        rawCommand: 'help',
        argsText: '',
        args: [],
        triggeredByMention: true,
      };
    }
    return null;
  }

  const firstSpace = body.search(/\s/);
  const rawCommand = firstSpace === -1 ? body : body.slice(0, firstSpace);
  const argsText = firstSpace === -1 ? '' : body.slice(firstSpace).trim();
  const args = argsText ? argsText.split(/\s+/) : [];
  const command = normalizeFluxerCommandName(rawCommand);

  return {
    command,
    rawCommand,
    argsText,
    args,
    triggeredByMention,
  };
}

export type PickerSelectionResult =
  | { kind: 'cancel' }
  | { kind: 'all' }
  | { kind: 'only' }
  | { kind: 'indices'; indices: number[] }
  | { kind: 'invalid' };

/**
 * Parses a user text reply for Search or `&list=` Playlist pickers.
 * Examples: "1", "1,3,5", "2-5", "1 3 4", "all", "only", "cancel".
 * Indices in the returned array are 0-based and deduplicated in ascending order.
 */
export function parsePickerSelection(
  rawInput: string,
  maxCount: number,
  options: { allowAll?: boolean; allowOnly?: boolean; allowMultiple?: boolean } = {},
): PickerSelectionResult {
  const { allowAll = false, allowOnly = false, allowMultiple = true } = options;
  const normalized = rawInput.trim().toLowerCase();
  if (!normalized) return { kind: 'invalid' };

  if (['cancel', 'c', '取消', '算了', 'q', '0'].includes(normalized)) {
    return { kind: 'cancel' };
  }
  if (allowAll && ['all', 'a', '全部', '全選'].includes(normalized)) {
    return { kind: 'all' };
  }
  if (allowOnly && ['only', 'one', 'single', '單首', '只加這首', '這首'].includes(normalized)) {
    return { kind: 'only' };
  }

  const tokens = normalized.split(/[\s,，、]+/).filter(Boolean);
  if (tokens.length === 0) return { kind: 'invalid' };

  const picked = new Set<number>();
  for (const token of tokens) {
    const rangeMatch = token.match(/^(\d+)-(\d+)$/);
    if (rangeMatch) {
      if (!allowMultiple) return { kind: 'invalid' };
      const start = Number.parseInt(rangeMatch[1], 10);
      const end = Number.parseInt(rangeMatch[2], 10);
      if (start < 1 || end < 1 || start > maxCount || end > maxCount || start > end) {
        return { kind: 'invalid' };
      }
      for (let i = start; i <= end; i++) {
        picked.add(i - 1);
      }
      continue;
    }

    if (!/^\d+$/.test(token)) {
      return { kind: 'invalid' };
    }
    const num = Number.parseInt(token, 10);
    if (num < 1 || num > maxCount) {
      return { kind: 'invalid' };
    }
    picked.add(num - 1);
  }

  if (picked.size === 0) return { kind: 'invalid' };
  if (!allowMultiple && picked.size > 1) return { kind: 'invalid' };

  return {
    kind: 'indices',
    indices: [...picked].sort((a, b) => a - b),
  };
}
