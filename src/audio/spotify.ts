import crypto from 'node:crypto';
import type { PlaylistEntry, PlaylistInspection, Track } from '../types/music.js';
import type { GoLibrespotClient, GoLibrespotContextTrack } from './goLibrespotClient.js';
import { analyzeInputUrl, buildTrackKey, type SpotifyResourceType } from './playlistUrl.js';

export interface SpotifyTrackMeta {
  id: string;
  type: 'track' | 'episode';
  uri: string;
  trackKey: string;
  title: string;
  author: string;
  url: string;
  durationSec: number;
  thumbnail: string | null;
}

export interface SpotifyServiceOptions {
  client?: Pick<GoLibrespotClient, 'getContextTracks' | 'searchTracks'> | null;
  isClientReady?: () => boolean;
  fetchImpl?: typeof fetch;
}

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function cleanSpotifyText(input: unknown, fallback = ''): string {
  if (typeof input !== 'string') return fallback;
  return input.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim() || fallback;
}

function normalizeDurationSec(raw: unknown): number {
  const num = Number(raw ?? 0);
  if (!Number.isFinite(num) || num <= 0) return 0;
  // Spotify embed/API durations are in milliseconds (e.g. 210000 -> 210s)
  return Math.floor(num >= 1000 ? num / 1000 : num);
}

function pickBestImageUrl(entity: Record<string, unknown>): string | null {
  const visual = entity.visualIdentity as { image?: Array<{ url?: string; maxWidth?: number }> } | undefined;
  if (Array.isArray(visual?.image) && visual.image.length > 0) {
    const valid = visual.image.filter((img) => typeof img?.url === 'string' && img.url.length > 0);
    if (valid.length > 0) {
      valid.sort((a, b) => (b.maxWidth ?? 0) - (a.maxWidth ?? 0));
      return valid[0].url ?? null;
    }
  }

  const coverArt = entity.coverArt as { sources?: Array<{ url?: string; width?: number }> } | undefined;
  if (Array.isArray(coverArt?.sources) && coverArt.sources.length > 0) {
    const valid = coverArt.sources.filter((s) => typeof s?.url === 'string' && s.url.length > 0);
    if (valid.length > 0) {
      valid.sort((a, b) => (b.width ?? 0) - (a.width ?? 0));
      return valid[0].url ?? null;
    }
  }

  const images = entity.images as Array<{ url?: string; width?: number }> | undefined;
  if (Array.isArray(images) && images.length > 0) {
    const first = images.find((i) => typeof i?.url === 'string' && i.url.length > 0);
    if (first?.url) return first.url;
  }

  return null;
}

function extractEntityFromEmbedHtml(html: string): Record<string, unknown> {
  const match = html.match(
    /<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i,
  );
  if (!match?.[1]) {
    throw new Error('找不到 Spotify 頁面內嵌資料（可能為私人歌單或連結無效）。');
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(match[1]) as Record<string, unknown>;
  } catch {
    throw new Error('無法解析 Spotify 內嵌資料。');
  }

  const entity = (
    (
      ((parsed.props as Record<string, unknown> | undefined)?.pageProps as
        | Record<string, unknown>
        | undefined)?.state as Record<string, unknown> | undefined
    )?.data as Record<string, unknown> | undefined
  )?.entity as Record<string, unknown> | undefined;

  if (!entity || typeof entity !== 'object') {
    throw new Error('無法取得此 Spotify 資源資訊（可能為私人歌單或已被移除）。');
  }
  return entity;
}

function extractAuthorsFromObject(item: Record<string, unknown>, fallback = '未知藝人'): string {
  if (Array.isArray(item.artists) && item.artists.length > 0) {
    const names = item.artists
      .map((a) => (typeof a === 'string' ? a : (a as { name?: string })?.name))
      .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
      .map((n) => cleanSpotifyText(n));
    if (names.length > 0) return names.join(', ');
  }
  if (Array.isArray(item.artist_names) && item.artist_names.length > 0) {
    const names = item.artist_names
      .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
      .map((n) => cleanSpotifyText(n));
    if (names.length > 0) return names.join(', ');
  }
  const subtitle = cleanSpotifyText(item.subtitle);
  if (subtitle) return subtitle;
  return fallback;
}

export function parseSpotifyEmbedTrackHtml(
  html: string,
  expectedType: 'track' | 'episode',
  id: string,
): SpotifyTrackMeta {
  const entity = extractEntityFromEmbedHtml(html);
  const title = cleanSpotifyText(entity.title ?? entity.name, '未知 Spotify 曲目');
  const author = extractAuthorsFromObject(entity, '未知藝人');
  const durationSec = normalizeDurationSec(entity.duration ?? entity.durationMs ?? entity.duration_ms);
  const thumbnail = pickBestImageUrl(entity);
  const url = `https://open.spotify.com/${expectedType}/${id}`;

  return {
    id,
    type: expectedType,
    uri: `spotify:${expectedType}:${id}`,
    trackKey: `sp_${id}`,
    title,
    author,
    url,
    durationSec,
    thumbnail,
  };
}

export function parseSpotifyEmbedCollectionHtml(
  html: string,
  expectedType: 'album' | 'playlist' | 'artist' | 'show',
  id: string,
  maxItems = 150,
): PlaylistInspection {
  const entity = extractEntityFromEmbedHtml(html);
  const collectionTitle = cleanSpotifyText(entity.title ?? entity.name, 'Spotify 播放清單');
  const collectionThumb = pickBestImageUrl(entity);
  const rawList = (entity.trackList ?? entity.tracks ?? []) as Array<Record<string, unknown>>;

  const entries: PlaylistEntry[] = [];
  for (const item of rawList) {
    if (entries.length >= maxItems) break;
    if (!item || typeof item !== 'object') continue;
    const rawUri = typeof item.uri === 'string' ? item.uri.trim() : '';
    const uriMatch = rawUri.match(/^spotify:(track|episode):([A-Za-z0-9]{22})$/i);
    if (!uriMatch) continue;

    const itemType = uriMatch[1].toLowerCase() as 'track' | 'episode';
    const itemId = uriMatch[2];
    const itemUrl = `https://open.spotify.com/${itemType}/${itemId}`;
    const itemTitle = cleanSpotifyText(item.title ?? item.name, `未命名曲目 #${entries.length + 1}`);
    const itemAuthor = extractAuthorsFromObject(
      item,
      expectedType === 'artist' ? collectionTitle : '未知藝人',
    );
    const durationSec = normalizeDurationSec(item.duration ?? item.durationMs ?? item.duration_ms);
    // Albums genuinely share one cover art across tracks; playlists/artists should keep null until per-track enrichment
    const itemThumb = pickBestImageUrl(item) ?? (expectedType === 'album' ? collectionThumb : null);

    entries.push({
      index: entries.length,
      trackKey: `sp_${itemId}`,
      title: itemTitle,
      author: itemAuthor,
      url: itemUrl,
      durationSec,
      thumbnail: itemThumb,
    });
  }

  return {
    id,
    title: collectionTitle,
    url: `https://open.spotify.com/${expectedType}/${id}`,
    source: 'spotify',
    currentVideoId: null,
    currentEntryIndex: null,
    totalCount: entries.length,
    entries,
  };
}

export function extractSpotifyEmbedCollectionThumbnail(html: string): string | null {
  try {
    const entity = extractEntityFromEmbedHtml(html);
    return pickBestImageUrl(entity);
  } catch {
    return null;
  }
}

export function mapContextTrackToPlaylistEntry(
  item: GoLibrespotContextTrack,
  index: number,
  fallbackThumb: string | null = null,
): PlaylistEntry | null {
  const rawUri = typeof item.uri === 'string' ? item.uri.trim() : '';
  const uriMatch = rawUri.match(/^spotify:(track|episode):([A-Za-z0-9]{22})$/i);
  if (!uriMatch) return null;

  const itemType = uriMatch[1].toLowerCase() as 'track' | 'episode';
  const itemId = uriMatch[2];
  const url = `https://open.spotify.com/${itemType}/${itemId}`;
  const title = cleanSpotifyText(item.name ?? item.title, `未命名曲目 #${index + 1}`);
  const author = extractAuthorsFromObject(item as unknown as Record<string, unknown>, '未知藝人');
  const durationSec = normalizeDurationSec(item.duration ?? item.duration_ms);
  const thumbnail =
    (typeof item.album_cover_url === 'string' && item.album_cover_url) ||
    (typeof item.cover_url === 'string' && item.cover_url) ||
    fallbackThumb;

  return {
    index,
    trackKey: buildTrackKey(url),
    title,
    author,
    url,
    durationSec,
    thumbnail,
  };
}

export class SpotifyService {
  private readonly fetchImpl: typeof fetch;
  private readonly client: Pick<GoLibrespotClient, 'getContextTracks' | 'searchTracks'> | null;
  private readonly isClientReady: () => boolean;
  private readonly trackThumbnailCache = new Map<string, string>();

  constructor(options: SpotifyServiceOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.client = options.client ?? null;
    this.isClientReady = options.isClientReady ?? (() => Boolean(this.client));
  }

  private async fetchTrackThumbnailViaOembed(trackKey: string, trackUrl: string): Promise<string | null> {
    const cached = this.trackThumbnailCache.get(trackKey);
    if (cached) return cached;

    try {
      const res = await this.fetchImpl(
        `https://open.spotify.com/oembed?url=${encodeURIComponent(trackUrl)}`,
        {
          headers: { 'User-Agent': BROWSER_USER_AGENT },
          signal: AbortSignal.timeout(3_500),
        },
      );
      if (!res.ok) return null;
      const data = (await res.json()) as { thumbnail_url?: string };
      if (typeof data.thumbnail_url === 'string' && data.thumbnail_url.trim().length > 0) {
        const url = data.thumbnail_url.trim();
        if (this.trackThumbnailCache.size > 2000) {
          this.trackThumbnailCache.clear();
        }
        this.trackThumbnailCache.set(trackKey, url);
        return url;
      }
    } catch {
      // ignore individual oEmbed failures
    }
    return null;
  }

  /**
   * Concurrently enriches missing per-track album covers via Spotify's lightweight oEmbed endpoint
   * within a bounded total time budget so playlists show each song's own cover art instead of the playlist cover.
   */
  private async enrichMissingEntryThumbnails(
    entries: PlaylistEntry[],
    fallbackThumb: string | null = null,
    budgetMs = 5_000,
    concurrency = 8,
  ): Promise<PlaylistEntry[]> {
    const missing = entries.filter((e) => !e.thumbnail);
    if (missing.length === 0) return entries;

    const deadline = Date.now() + budgetMs;
    let cursor = 0;

    const worker = async () => {
      while (cursor < missing.length && Date.now() < deadline) {
        const entry = missing[cursor++];
        if (!entry) break;
        const thumb = await this.fetchTrackThumbnailViaOembed(entry.trackKey, entry.url);
        if (thumb) {
          entry.thumbnail = thumb;
        }
      }
    };

    const workerCount = Math.min(concurrency, missing.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    if (fallbackThumb) {
      for (const entry of entries) {
        if (!entry.thumbnail) {
          entry.thumbnail = fallbackThumb;
        }
      }
    }
    return entries;
  }

  /**
   * Expands allowlisted Spotify short URLs (`spotify.link`, `spoti.fi`) safely.
   */
  async expandShortUrl(shortUrl: string): Promise<string> {
    const analysis = analyzeInputUrl(shortUrl);
    if (analysis.source !== 'spotify' || !analysis.needsRedirect) {
      return analysis.normalizedUrl;
    }

    const res = await this.fetchImpl(shortUrl, {
      redirect: 'follow',
      headers: { 'User-Agent': BROWSER_USER_AGENT },
      signal: AbortSignal.timeout(12_000),
    });

    const finalAnalysis = analyzeInputUrl(res.url);
    if (finalAnalysis.source === 'spotify' && !finalAnalysis.needsRedirect) {
      return finalAnalysis.normalizedUrl;
    }

    // Branch.io interstitial HTML fallback (meta og:url / canonical / open.spotify.com match)
    const html = await res.text().catch(() => '');
    const metaMatch =
      html.match(/<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']+)["']/i) ??
      html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i) ??
      html.match(/https:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(?:track|album|playlist|artist|episode|show)\/[A-Za-z0-9]{22}/i);

    const candidate = metaMatch?.[1] ?? metaMatch?.[0];
    if (candidate) {
      const candidateAnalysis = analyzeInputUrl(candidate);
      if (candidateAnalysis.source === 'spotify' && !candidateAnalysis.needsRedirect) {
        return candidateAnalysis.normalizedUrl;
      }
    }

    throw new Error('無法展開此 Spotify 短網址，請改貼完整 open.spotify.com 連結。');
  }

  async getTrack(type: 'track' | 'episode', id: string): Promise<SpotifyTrackMeta> {
    const embedUrl = `https://open.spotify.com/embed/${type}/${id}`;
    try {
      const res = await this.fetchImpl(embedUrl, {
        headers: { 'User-Agent': BROWSER_USER_AGENT },
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) {
        const html = await res.text();
        return parseSpotifyEmbedTrackHtml(html, type, id);
      }
      if (res.status === 404) {
        throw new Error('找不到此 Spotify 曲目（連結無效或曲目已下架）。');
      }
    } catch (err) {
      // Fall through to oEmbed for transient embed markup changes unless explicitly 404
      if ((err as Error).message.includes('已下架')) {
        throw err;
      }
    }

    // Lightweight oEmbed fallback
    const canonicalUrl = `https://open.spotify.com/${type}/${id}`;
    const oembedRes = await this.fetchImpl(
      `https://open.spotify.com/oembed?url=${encodeURIComponent(canonicalUrl)}`,
      {
        headers: { 'User-Agent': BROWSER_USER_AGENT },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!oembedRes.ok) {
      throw new Error(`無法取得 Spotify 曲目資訊 (HTTP ${oembedRes.status})。`);
    }
    const oembed = (await oembedRes.json()) as { title?: string; thumbnail_url?: string };
    return {
      id,
      type,
      uri: `spotify:${type}:${id}`,
      trackKey: `sp_${id}`,
      title: cleanSpotifyText(oembed.title, '未知 Spotify 曲目'),
      author: 'Spotify',
      url: canonicalUrl,
      durationSec: 0,
      thumbnail: oembed.thumbnail_url ?? null,
    };
  }

  async resolveSingleTrack(
    urlOrUri: string,
    requester: { id: string; name: string },
  ): Promise<Track> {
    const expanded = await this.expandShortUrl(urlOrUri);
    const analysis = analyzeInputUrl(expanded);
    if (
      analysis.source !== 'spotify' ||
      (analysis.spotifyType !== 'track' && analysis.spotifyType !== 'episode') ||
      !analysis.videoId
    ) {
      throw new Error('此連結不是有效的 Spotify 單曲或單集連結。');
    }

    const meta = await this.getTrack(analysis.spotifyType, analysis.videoId);
    return {
      id: crypto.randomUUID(),
      trackKey: meta.trackKey,
      title: meta.title,
      author: meta.author,
      url: meta.url,
      durationSec: meta.durationSec,
      thumbnail: meta.thumbnail,
      source: 'spotify',
      requesterId: requester.id,
      requesterName: requester.name,
      addedAt: Date.now(),
      cacheState: 'idle',
      cacheProgress: 0,
    };
  }

  async inspectCollection(
    type: Exclude<SpotifyResourceType, 'track' | 'episode' | 'short'>,
    id: string,
    maxItems = 150,
  ): Promise<PlaylistInspection> {
    const uri = `spotify:${type}:${id}`;
    const canonicalUrl = `https://open.spotify.com/${type}/${id}`;

    // Try authenticated go-librespot local API first (supports private playlists & >100 tracks)
    if (this.client && this.isClientReady()) {
      try {
        const rawTracks = await this.client.getContextTracks(uri);
        const mapped = rawTracks
          .slice(0, maxItems)
          .map((item, idx) => mapContextTrackToPlaylistEntry(item, idx))
          .filter((e): e is PlaylistEntry => e !== null)
          .map((e, idx) => ({ ...e, index: idx }));

        if (mapped.length > 0) {
          // Optionally enrich playlist/album title via oEmbed without blocking failure
          let title = type === 'album' ? 'Spotify 專輯' : type === 'artist' ? 'Spotify 藝人熱門歌曲' : 'Spotify 播放清單';
          try {
            const oembedRes = await this.fetchImpl(
              `https://open.spotify.com/oembed?url=${encodeURIComponent(canonicalUrl)}`,
              { signal: AbortSignal.timeout(5_000) },
            );
            if (oembedRes.ok) {
              const oembed = (await oembedRes.json()) as { title?: string };
              if (oembed.title) title = cleanSpotifyText(oembed.title, title);
            }
          } catch {
            // keep default title
          }

          if (type !== 'album') {
            await this.enrichMissingEntryThumbnails(mapped, null);
          }

          return {
            id,
            title,
            url: canonicalUrl,
            source: 'spotify',
            currentVideoId: null,
            currentEntryIndex: null,
            totalCount: mapped.length,
            entries: mapped,
          };
        }
      } catch {
        // Fall back seamlessly to public embed page
      }
    }

    const embedUrl = `https://open.spotify.com/embed/${type}/${id}`;
    const res = await this.fetchImpl(embedUrl, {
      headers: { 'User-Agent': BROWSER_USER_AGENT },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      if (res.status === 404) {
        throw new Error('無法讀取此 Spotify 清單（可能為私人歌單或連結無效，請確認歌單已設為公開或已登入對應 Premium 帳號）。');
      }
      throw new Error(`無法讀取 Spotify 清單 (HTTP ${res.status})。`);
    }

    const html = await res.text();
    const inspection = parseSpotifyEmbedCollectionHtml(html, type, id, maxItems);
    if (type !== 'album') {
      const collectionThumb = extractSpotifyEmbedCollectionThumbnail(html);
      await this.enrichMissingEntryThumbnails(inspection.entries, collectionThumb);
    }
    return inspection;
  }

  async searchTracks(query: string, limit = 10): Promise<PlaylistEntry[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    if (!this.client || !this.isClientReady()) {
      throw new Error(
        'Spotify 直連引擎尚未連線就緒，無法搜尋 Spotify 曲庫（請先完成 Spotify Premium 裝置授權，或改貼 Spotify 連結）。',
      );
    }

    try {
      const raw = await this.client.searchTracks(trimmed, limit);
      return raw
        .map((item, idx) => mapContextTrackToPlaylistEntry(item, idx))
        .filter((e): e is PlaylistEntry => e !== null)
        .map((e, idx) => ({ ...e, index: idx }));
    } catch (err) {
      throw new Error(
        `Spotify 曲庫搜尋暫時無法使用（${(err as Error).message}）。請改貼 Spotify 連結或使用 Spotify App 直接投放。`,
      );
    }
  }
}
