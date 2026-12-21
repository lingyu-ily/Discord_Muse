import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BinaryManager } from './binaryManager.js';
import { analyzeInputUrl, buildTrackKey, type UrlAnalysis } from './playlistUrl.js';
import { SpotifyService } from './spotify.js';
import type { PlaybackSourceMode, PlaylistEntry, PlaylistInspection, Track } from '../types/music.js';

export function validateQueryForMode(
  analysis: UrlAnalysis,
  mode: PlaybackSourceMode,
): string | null {
  if (mode === 'youtube' && analysis.source === 'spotify') {
    return '目前伺服器為「YouTube 模式」，不支援 Spotify 連結。請先至 `/settings playback`、快速設定面板或網頁「伺服器設定」切換為「Spotify 模式」或「雙模式」。';
  }
  if (mode === 'spotify' && analysis.isUrl && analysis.source !== 'spotify') {
    return '目前伺服器為「Spotify 模式」，僅支援 Spotify 連結或關鍵字搜尋。若需同時播放 YouTube 等其他來源，請至設定切換為「雙模式」。';
  }
  return null;
}

export function isTrackAllowedInMode(
  track: Pick<Track, 'source' | 'url' | 'trackKey'>,
  mode: PlaybackSourceMode,
): boolean {
  const isSpotify =
    track.source.toLowerCase() === 'spotify' ||
    track.trackKey.startsWith('sp_') ||
    analyzeInputUrl(track.url).source === 'spotify';
  if (mode === 'youtube') return !isSpotify;
  if (mode === 'spotify') return isSpotify;
  return true;
}

interface YtdlpJson {
  id?: string;
  title?: string;
  uploader?: string;
  channel?: string;
  artist?: string;
  webpage_url?: string;
  url?: string;
  duration?: number;
  thumbnail?: string;
  thumbnails?: Array<{ url?: string }>;
  extractor_key?: string;
  extractor?: string;
  entries?: YtdlpJson[];
  _type?: string;
}

export class YtDlpService {
  private readonly spotify: SpotifyService;

  constructor(
    private readonly binaries: BinaryManager,
    private readonly getCookiesPath: () => string,
    spotify?: SpotifyService,
  ) {
    this.spotify = spotify ?? new SpotifyService();
  }

  async prepareQuery(rawInput: string): Promise<{ query: string; analysis: UrlAnalysis }> {
    const trimmed = rawInput.trim();
    const initial = analyzeInputUrl(trimmed);
    if (initial.source === 'spotify' && initial.needsRedirect) {
      const expanded = await this.spotify.expandShortUrl(trimmed);
      return { query: expanded, analysis: analyzeInputUrl(expanded) };
    }
    return { query: initial.isUrl ? initial.normalizedUrl : trimmed, analysis: initial };
  }

  private buildCommonArgs(): string[] {
    const args = ['--no-warnings', '--ignore-errors'];
    const cookies = this.getCookiesPath().trim();
    if (cookies && fs.existsSync(cookies)) {
      args.push('--cookies', cookies);
    }
    return args;
  }

  private async runJson(args: string[], timeoutMs = 45_000): Promise<YtdlpJson> {
    const bin = await this.binaries.resolveYtdlp();
    const fullArgs = [...this.buildCommonArgs(), ...args];

    return new Promise((resolve, reject) => {
      const proc = spawn(bin, fullArgs, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: this.binaries.getYtdlpEnv(),
      });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        proc.kill('SIGKILL');
        reject(new Error('yt-dlp 解析逾時'));
      }, timeoutMs);

      proc.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      proc.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });

      proc.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });

      proc.on('close', (code) => {
        clearTimeout(timer);
        const trimmed = stdout.trim();
        if (!trimmed) {
          reject(new Error(`yt-dlp 失敗 (code ${code}): ${stderr.trim() || '無輸出'}`));
          return;
        }
        try {
          // Sometimes multiple JSON objects are separated by newline; parse first valid line or whole output
          const firstLine = trimmed.split(/\r?\n/).find((l) => l.trim().startsWith('{')) ?? trimmed;
          resolve(JSON.parse(firstLine) as YtdlpJson);
        } catch (err) {
          reject(new Error(`無法解析 yt-dlp JSON: ${(err as Error).message}`));
        }
      });
    });
  }

  private pickThumbnail(item: YtdlpJson): string | null {
    if (item.thumbnail) return item.thumbnail;
    if (Array.isArray(item.thumbnails) && item.thumbnails.length > 0) {
      const last = item.thumbnails[item.thumbnails.length - 1];
      if (last?.url) return last.url;
    }
    if (item.id && (item.extractor_key?.toLowerCase().includes('youtube') || item.url?.includes('youtube'))) {
      return `https://i.ytimg.com/vi/${item.id}/hqdefault.jpg`;
    }
    return null;
  }

  private normalizeEntryUrl(item: YtdlpJson, fallbackSource: string): string {
    const candidate = item.webpage_url || item.url || '';
    if (/^https?:\/\//i.test(candidate)) return candidate;
    if (item.id && (fallbackSource === 'youtube' || item.extractor_key?.toLowerCase().includes('youtube'))) {
      return `https://www.youtube.com/watch?v=${item.id}`;
    }
    return candidate;
  }

  async inspectPlaylist(url: string, maxItems = 150): Promise<PlaylistInspection> {
    const { query, analysis } = await this.prepareQuery(url);
    if (analysis.source === 'spotify') {
      if (
        !analysis.spotifyType ||
        analysis.spotifyType === 'track' ||
        analysis.spotifyType === 'episode' ||
        analysis.spotifyType === 'short' ||
        !analysis.listId
      ) {
        throw new Error('此連結不是有效的 Spotify 專輯、播放清單、藝人或節目連結。');
      }
      return this.spotify.inspectCollection(analysis.spotifyType, analysis.listId, maxItems);
    }

    const data = await this.runJson([
      '--flat-playlist',
      '--dump-single-json',
      '--playlist-end',
      String(maxItems),
      query,
    ], 60_000);

    const rawEntries = Array.isArray(data.entries) ? data.entries.filter(Boolean) : [];
    const entries: PlaylistEntry[] = rawEntries
      .map((item, idx) => {
        const entryUrl = this.normalizeEntryUrl(item, analysis.source);
        if (!entryUrl) return null;
        const title = item.title?.trim() || `未命名曲目 #${idx + 1}`;
        // Skip private/deleted placeholders
        if (title === '[Private video]' || title === '[Deleted video]') return null;
        return {
          index: idx,
          trackKey: buildTrackKey(entryUrl, item.id, item.extractor_key || item.extractor || analysis.source),
          title,
          author: item.artist || item.uploader || item.channel || '未知作者',
          url: entryUrl,
          durationSec: Math.max(0, Math.floor(Number(item.duration ?? 0))),
          thumbnail: this.pickThumbnail(item),
        };
      })
      .filter((e): e is PlaylistEntry => e !== null);

    // Re-index cleanly after filtering unavailable videos
    const cleanEntries = entries.map((e, i) => ({ ...e, index: i }));
    let currentEntryIndex: number | null = null;
    if (analysis.videoId) {
      const found = cleanEntries.findIndex(
        (e) => e.trackKey === `yt_${analysis.videoId}` || e.url.includes(analysis.videoId!),
      );
      if (found >= 0) currentEntryIndex = found;
    }

    return {
      id: data.id || analysis.listId || crypto.randomUUID(),
      title: data.title?.trim() || '播放清單 / 合輯',
      url,
      source: data.extractor_key || analysis.source,
      currentVideoId: analysis.videoId,
      currentEntryIndex,
      totalCount: cleanEntries.length,
      entries: cleanEntries,
    };
  }

  async resolveSingleTrack(
    queryOrUrl: string,
    requester: { id: string; name: string },
    options: { sourceMode?: PlaybackSourceMode } = {},
  ): Promise<Track> {
    const { query, analysis } = await this.prepareQuery(queryOrUrl);
    if (analysis.source === 'spotify') {
      return this.spotify.resolveSingleTrack(query, requester);
    }

    if (!analysis.isUrl && options.sourceMode === 'spotify') {
      const results = await this.spotify.searchTracks(query, 1);
      const top = results[0];
      if (!top) {
        throw new Error(`在 Spotify 曲庫中找不到「${query}」的相關曲目。`);
      }
      return {
        id: crypto.randomUUID(),
        trackKey: top.trackKey,
        title: top.title,
        author: top.author,
        url: top.url,
        durationSec: top.durationSec,
        thumbnail: top.thumbnail,
        source: 'spotify',
        requesterId: requester.id,
        requesterName: requester.name,
        addedAt: Date.now(),
        cacheState: 'idle',
        cacheProgress: 0,
      };
    }

    const target = analysis.isUrl
      ? analysis.singleVideoUrl || analysis.normalizedUrl
      : `ytsearch1:${query.trim()}`;

    const data = await this.runJson(['--no-playlist', '--dump-single-json', target]);
    const item =
      data._type === 'playlist' && Array.isArray(data.entries) && data.entries[0]
        ? data.entries[0]
        : data;

    const finalUrl = this.normalizeEntryUrl(item, analysis.source);
    if (!finalUrl) {
      throw new Error('找不到符合的音樂或無法解析此網址。');
    }

    const trackKey = buildTrackKey(
      finalUrl,
      item.id,
      item.extractor_key || item.extractor || analysis.source,
    );

    return {
      id: crypto.randomUUID(),
      trackKey,
      title: item.title?.trim() || '未知曲目',
      author: item.artist || item.uploader || item.channel || '未知作者',
      url: finalUrl,
      durationSec: Math.max(0, Math.floor(Number(item.duration ?? 0))),
      thumbnail: this.pickThumbnail(item),
      source: item.extractor_key || analysis.source,
      requesterId: requester.id,
      requesterName: requester.name,
      addedAt: Date.now(),
      cacheState: 'idle',
      cacheProgress: 0,
    };
  }

  async searchTracks(
    query: string,
    limit = 10,
    source: 'youtube' | 'spotify' = 'youtube',
  ): Promise<PlaylistEntry[]> {
    if (source === 'spotify') {
      return this.spotify.searchTracks(query, limit);
    }

    const safeLimit = Math.max(1, Math.min(20, limit));
    const data = await this.runJson([
      '--flat-playlist',
      '--dump-single-json',
      `ytsearch${safeLimit}:${query.trim()}`,
    ]);

    const rawEntries = Array.isArray(data.entries) ? data.entries.filter(Boolean) : [];
    return rawEntries
      .map((item, idx) => {
        const entryUrl = this.normalizeEntryUrl(item, 'youtube');
        if (!entryUrl) return null;
        return {
          index: idx,
          trackKey: buildTrackKey(entryUrl, item.id, item.extractor_key || 'youtube'),
          title: item.title?.trim() || `搜尋結果 #${idx + 1}`,
          author: item.artist || item.uploader || item.channel || '未知作者',
          url: entryUrl,
          durationSec: Math.max(0, Math.floor(Number(item.duration ?? 0))),
          thumbnail: this.pickThumbnail(item),
        };
      })
      .filter((e): e is PlaylistEntry => e !== null);
  }

  /**
   * Downloads best audio to a `.part` file then atomically renames it into `cacheDir`.
   * Returns the final downloaded file path and size in bytes.
   */
  async downloadAudio(
    url: string,
    cacheDir: string,
    trackKey: string,
    onProgress?: (percent: number) => void,
  ): Promise<{ filePath: string; fileSizeBytes: number }> {
    const bin = await this.binaries.resolveYtdlp();
    const safeName = trackKey.replace(/[^a-zA-Z0-9_-]/g, '_');
    const tempPrefix = `${safeName}.${Date.now()}.dl`;
    const outputTemplate = path.join(cacheDir, `${tempPrefix}.%(ext)s`);

    const args = [
      ...this.buildCommonArgs(),
      '--no-playlist',
      '--newline',
      '--progress',
      '-f',
      'bestaudio[acodec=opus]/bestaudio/best',
      '--no-part',
      '-o',
      outputTemplate,
      url,
    ];

    await new Promise<void>((resolve, reject) => {
      const proc = spawn(bin, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: this.binaries.getYtdlpEnv(),
      });
      let stderr = '';

      const handleChunk = (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        const matches = text.match(/(\d+(?:\.\d+)?)%/g);
        if (matches && onProgress) {
          const last = matches[matches.length - 1];
          const pct = Math.max(0, Math.min(99, Math.round(parseFloat(last))));
          if (Number.isFinite(pct)) onProgress(pct);
        }
      };

      proc.stdout.on('data', handleChunk);
      proc.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
        handleChunk(chunk);
      });

      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`yt-dlp 下載失敗 (code ${code}): ${stderr.trim().slice(-400)}`));
        }
      });
    });

    // Find downloaded file matching tempPrefix
    const files = fs.readdirSync(cacheDir).filter((f) => f.startsWith(`${tempPrefix}.`));
    if (files.length === 0) {
      throw new Error('yt-dlp 完成但找不到輸出檔案');
    }

    const downloadedPath = path.join(cacheDir, files[0]);
    const ext = path.extname(files[0]) || '.webm';
    const finalPath = path.join(cacheDir, `${safeName}${ext}`);

    // Remove older file for same trackKey if extension changed
    for (const existing of fs.readdirSync(cacheDir)) {
      if (existing.startsWith(`${safeName}.`) && !existing.startsWith(`${tempPrefix}.`)) {
        try {
          fs.unlinkSync(path.join(cacheDir, existing));
        } catch {
          // ignore
        }
      }
    }

    fs.renameSync(downloadedPath, finalPath);
    const stat = fs.statSync(finalPath);
    onProgress?.(100);
    return { filePath: finalPath, fileSizeBytes: stat.size };
  }

  /**
   * Resolves a direct stream URL as fallback when a track is not yet cached.
   */
  async getDirectStreamUrl(url: string): Promise<string> {
    const bin = await this.binaries.resolveYtdlp();
    const args = [
      ...this.buildCommonArgs(),
      '--no-playlist',
      '-f',
      'bestaudio[acodec=opus]/bestaudio/best',
      '-g',
      url,
    ];

    return new Promise((resolve, reject) => {
      const proc = spawn(bin, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: this.binaries.getYtdlpEnv(),
      });
      let stdout = '';
      let stderr = '';
      proc.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
      proc.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
      proc.on('error', reject);
      proc.on('close', (code) => {
        const line = stdout.trim().split(/\r?\n/)[0]?.trim();
        if (code === 0 && line) {
          resolve(line);
        } else {
          reject(new Error(`無法取得串流網址 (code ${code}): ${stderr.trim()}`));
        }
      });
    });
  }
}
