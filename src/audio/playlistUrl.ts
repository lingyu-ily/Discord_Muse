import crypto from 'node:crypto';

export interface UrlAnalysis {
  isUrl: boolean;
  isPlaylist: boolean;
  hasSingleVideo: boolean;
  videoId: string | null;
  listId: string | null;
  singleVideoUrl: string | null;
  normalizedUrl: string;
  source: 'youtube' | 'soundcloud' | 'bilibili' | 'direct' | 'search';
}

export function isHttpUrl(input: string): boolean {
  const trimmed = input.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const u = new URL(trimmed);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function analyzeInputUrl(rawInput: string): UrlAnalysis {
  const trimmed = rawInput.trim();
  if (!isHttpUrl(trimmed)) {
    return {
      isUrl: false,
      isPlaylist: false,
      hasSingleVideo: false,
      videoId: null,
      listId: null,
      singleVideoUrl: null,
      normalizedUrl: trimmed,
      source: 'search',
    };
  }

  const parsed = new URL(trimmed);
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');

  // YouTube & YouTube Music
  if (
    host === 'youtube.com' ||
    host === 'm.youtube.com' ||
    host === 'music.youtube.com' ||
    host === 'youtu.be'
  ) {
    let videoId: string | null = null;
    if (host === 'youtu.be') {
      const seg = parsed.pathname.split('/').filter(Boolean)[0];
      videoId = seg || null;
    } else if (parsed.pathname === '/watch') {
      videoId = parsed.searchParams.get('v');
    } else if (parsed.pathname.startsWith('/shorts/')) {
      videoId = parsed.pathname.split('/')[2] || null;
    } else if (parsed.pathname.startsWith('/live/')) {
      videoId = parsed.pathname.split('/')[2] || null;
    }

    const listId = parsed.searchParams.get('list');
    const isPlaylistPath = parsed.pathname === '/playlist';
    const isPlaylist = Boolean(listId && listId.trim().length > 0) || isPlaylistPath;
    const singleVideoUrl = videoId ? `https://www.youtube.com/watch?v=${videoId}` : null;

    return {
      isUrl: true,
      isPlaylist,
      hasSingleVideo: Boolean(videoId),
      videoId,
      listId,
      singleVideoUrl,
      normalizedUrl: trimmed,
      source: 'youtube',
    };
  }

  // SoundCloud sets / playlists
  if (host === 'soundcloud.com' || host === 'm.soundcloud.com') {
    const isSet = parsed.pathname.includes('/sets/');
    return {
      isUrl: true,
      isPlaylist: isSet,
      hasSingleVideo: !isSet,
      videoId: null,
      listId: isSet ? parsed.pathname : null,
      singleVideoUrl: !isSet ? trimmed : null,
      normalizedUrl: trimmed,
      source: 'soundcloud',
    };
  }

  // Bilibili collections / playlists
  if (host.endsWith('bilibili.com') || host === 'b23.tv') {
    const hasCollection =
      parsed.pathname.includes('/medialist/') ||
      parsed.pathname.includes('/lists/') ||
      parsed.searchParams.has('sid');
    return {
      isUrl: true,
      isPlaylist: hasCollection,
      hasSingleVideo: !hasCollection,
      videoId: null,
      listId: hasCollection ? parsed.pathname : null,
      singleVideoUrl: !hasCollection ? trimmed : null,
      normalizedUrl: trimmed,
      source: 'bilibili',
    };
  }

  return {
    isUrl: true,
    isPlaylist: false,
    hasSingleVideo: true,
    videoId: null,
    listId: null,
    singleVideoUrl: trimmed,
    normalizedUrl: trimmed,
    source: 'direct',
  };
}

export function buildTrackKey(url: string, extractorId?: string | null, extractor?: string | null): string {
  const analysis = analyzeInputUrl(url);
  if (analysis.source === 'youtube' && analysis.videoId) {
    return `yt_${analysis.videoId}`;
  }
  if (extractor && extractorId) {
    const safePrefix = extractor.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12);
    const safeId = extractorId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
    if (safePrefix && safeId) {
      return `${safePrefix}_${safeId}`;
    }
  }
  const hash = crypto.createHash('sha256').update(url.trim()).digest('hex').slice(0, 24);
  return `url_${hash}`;
}
