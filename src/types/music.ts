export type LoopMode = 'off' | 'track' | 'queue';

export type DefaultPlaylistMode = 'shuffle' | 'sequential';

export type TrackFadeMode = 'sequential' | 'crossfade';

export type PlaybackSourceMode = 'youtube' | 'spotify' | 'dual';

export type CacheBucket = 'youtube' | 'spotify';

export type SpotifyDaemonState = 'disabled' | 'starting' | 'awaiting_auth' | 'ready' | 'error';

export interface SpotifyDaemonStatus {
  enabled: boolean;
  state: SpotifyDaemonState;
  bitrate: number;
  authUrl: string | null;
  accountUsername: string | null;
  lastError: string | null;
  activeDownloads: number;
  pendingDownloads: number;
}

export interface SpotifyCacheStats {
  enabled: boolean;
  cacheDir: string;
  totalBytes: number;
  maxBytes: number;
  fileCount: number;
  activeDownloads: number;
  pendingDownloads: number;
  entries: Array<CacheEntry & { isProtected: boolean }>;
}

export type CacheState = 'idle' | 'queued' | 'downloading' | 'cached' | 'failed';

export type PlatformId = 'discord' | 'fluxer';

export type ActionReplyMode = 'ephemeral' | 'channel' | 'channel_autodelete' | 'silent';

export type ActionSource = 'discord' | 'fluxer' | 'web' | 'system';

export type RpcActivityType = 'Listening' | 'Playing' | 'Watching' | 'Custom';

export interface LoudnessInfo {
  inputI: number;
  inputTp: number;
  inputLra: number;
  inputThresh: number;
  targetOffset: number;
}

export interface Track {
  /** Unique ID for this queue item instance */
  id: string;
  /** Canonical key for disk caching (e.g. yt:<videoId> or url:<hash>) */
  trackKey: string;
  title: string;
  author: string;
  url: string;
  durationSec: number;
  thumbnail: string | null;
  source: string;
  requesterId: string;
  requesterName: string;
  addedAt: number;
  cacheState: CacheState;
  cacheProgress: number;
  isDefaultPlaylist?: boolean;
  defaultPlaylistId?: string;
}

export interface DefaultPlaylistSummary {
  id: string;
  name: string;
  trackCount: number;
}

export interface DefaultPlaylistTrack {
  playlistId: string;
  id: string;
  guildId: string;
  position: number;
  trackKey: string;
  title: string;
  author: string;
  url: string;
  durationSec: number;
  thumbnail: string | null;
  source: string;
  addedById: string;
  addedByName: string;
  addedAt: number;
  cacheState?: CacheState;
  cacheProgress?: number;
}

export interface PlaylistEntry {
  index: number;
  trackKey: string;
  title: string;
  author: string;
  url: string;
  durationSec: number;
  thumbnail: string | null;
}

export interface PlaylistInspection {
  id: string;
  title: string;
  url: string;
  source: string;
  currentVideoId: string | null;
  currentEntryIndex: number | null;
  totalCount: number;
  entries: PlaylistEntry[];
}

export interface GlobalSettings {
  rpcPresenceEnabled: boolean;
  rpcActivityType: RpcActivityType;
  rpcTemplate: string;
  rpcIdleText: string;
  cacheEnabled: boolean;
  cacheMaxSizeMb: number;
  precacheConcurrency: number;
  ytdlpCookiesPath: string;
  webPublicUrl: string;
  spotifyCacheEnabled: boolean;
  spotifyCacheMaxSizeMb: number;
}

export interface GuildSettings {
  guildId: string;
  controlChannelId: string | null;
  controlMessageId: string | null;
  controlChannelDirectRequest: boolean;
  controlPanelRemoveReactions: boolean;
  actionReplyMode: ActionReplyMode;
  actionReplyDeleteSec: number;
  ephemeralAutoDeleteEnabled: boolean;
  ephemeralDeleteSec: number;
  logChannelId: string | null;
  logEnabled: boolean;
  logSources: ActionSource[];
  emptyChannelTimeoutSec: number;
  autoResumeOnRejoin: boolean;
  voiceStatusEnabled: boolean;
  voiceStatusTemplate: string;
  defaultVolume: number;
  normalizeVolume: boolean;
  normalizeTargetLufs: number;
  maxQueueSize: number;
  djRoleId: string | null;
  webAccessRoleId: string | null;
  webAccessTtlMin: number;
  requireSameVoiceChannel: boolean;
  defaultPlaylistEnabled: boolean;
  defaultPlaylistMode: DefaultPlaylistMode;
  defaultPlaylistInterruptOnRequest: boolean;
  pauseFadeEnabled: boolean;
  pauseFadeSec: number;
  trackFadeEnabled: boolean;
  trackFadeMode: TrackFadeMode;
  trackFadeSec: number;
  playbackSourceMode: PlaybackSourceMode;
}

export interface CacheEntry {
  trackKey: string;
  cacheBucket?: CacheBucket;
  sourceUrl: string;
  title: string;
  author: string;
  durationSec: number;
  thumbnail: string | null;
  filePath: string;
  fileSizeBytes: number;
  loudness: LoudnessInfo | null;
  lastAccessedAt: number;
  createdAt: number;
}

export interface ActionLogEntry {
  id: number;
  guildId: string;
  actorId: string;
  actorName: string;
  source: ActionSource;
  action: string;
  details: string;
  createdAt: number;
}

export interface GuildPlayerSnapshot {
  guildId: string;
  voiceChannelId: string | null;
  voiceChannelName: string | null;
  humanCount: number;
  status: 'idle' | 'buffering' | 'playing' | 'paused';
  pausedByEmptyChannel: boolean;
  emptyLeaveAt: number | null;
  currentTrack: Track | null;
  positionSec: number;
  durationSec: number;
  volume: number;
  normalizeVolume: boolean;
  normalizeTargetLufs: number;
  loopMode: LoopMode;
  queue: Track[];
  historyCount: number;
  playingDefaultPlaylist: boolean;
  defaultPlaylistEnabled: boolean;
  defaultPlaylistMode: DefaultPlaylistMode;
  activeDefaultPlaylistId: string;
  activeDefaultPlaylistName: string;
  defaultPlaylistCount: number;
  defaultPlaylistSuppressed: boolean;
  pauseFadeEnabled: boolean;
  pauseFadeSec: number;
  trackFadeEnabled: boolean;
  trackFadeMode: TrackFadeMode;
  trackFadeSec: number;
  playbackSourceMode: PlaybackSourceMode;
  updatedAt: number;
}
