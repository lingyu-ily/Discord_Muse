import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BinaryManager } from './binaryManager.js';
import { analyzeInputUrl, buildTrackKey } from './playlistUrl.js';
import type { PlaylistEntry, PlaylistInspection, Track } from '../types/music.js';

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
  constructor(
    private readonly binaries: BinaryManager,
    private readonly getCookiesPath: () => string,
  ) {}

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
    const analysis = analyzeInputUrl(url);
    const data = await this.runJson([
      '--flat-playlist',
      '--dump-single-json',
      '--playlist-end',
      String(maxItems),
      url,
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
  ): Promise<Track> {
    const analysis = analyzeInputUrl(queryOrUrl);
    const target = analysis.isUrl
      ? analysis.singleVideoUrl || analysis.normalizedUrl
      : `ytsearch1:${queryOrUrl.trim()}`;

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

  async searchTracks(query: string, limit = 10): Promise<PlaylistEntry[]> {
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
