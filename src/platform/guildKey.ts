export type PlatformId = 'discord' | 'fluxer';

export const FLUXER_GUILD_PREFIX = 'fluxer:';

export function toInternalGuildId(platform: PlatformId, rawGuildId: string): string {
  if (platform === 'fluxer') {
    return rawGuildId.startsWith(FLUXER_GUILD_PREFIX)
      ? rawGuildId
      : `${FLUXER_GUILD_PREFIX}${rawGuildId}`;
  }
  return rawGuildId;
}

export function parseInternalGuildId(internalGuildId: string): {
  platform: PlatformId;
  rawGuildId: string;
} {
  if (internalGuildId.startsWith(FLUXER_GUILD_PREFIX)) {
    return {
      platform: 'fluxer',
      rawGuildId: internalGuildId.slice(FLUXER_GUILD_PREFIX.length),
    };
  }
  return {
    platform: 'discord',
    rawGuildId: internalGuildId,
  };
}

export function isFluxerGuildId(internalGuildId: string): boolean {
  return internalGuildId.startsWith(FLUXER_GUILD_PREFIX);
}

export function getPlatformDisplayName(platform: PlatformId): string {
  return platform === 'fluxer' ? 'Fluxer' : 'Discord';
}
