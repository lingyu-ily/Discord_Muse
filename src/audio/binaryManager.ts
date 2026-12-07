import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import ffmpegStatic from 'ffmpeg-static';

export class BinaryManager {
  private resolvedYtdlp: string | null = null;
  private resolvedFfmpeg: string | null = null;
  private downloadingYtdlp: Promise<string> | null = null;

  constructor(
    private readonly binDir: string,
    private readonly configuredYtdlp: string = '',
    private readonly configuredFfmpeg: string = '',
  ) {
    fs.mkdirSync(this.binDir, { recursive: true });
  }

  private isExecutableAvailable(cmd: string, args: string[] = ['--version']): boolean {
    try {
      const res = spawnSync(cmd, args, { stdio: 'ignore', timeout: 5000 });
      return res.status === 0;
    } catch {
      return false;
    }
  }

  resolveFfmpeg(): string {
    if (this.resolvedFfmpeg) return this.resolvedFfmpeg;

    if (this.configuredFfmpeg && this.isExecutableAvailable(this.configuredFfmpeg, ['-version'])) {
      this.resolvedFfmpeg = this.configuredFfmpeg;
      return this.resolvedFfmpeg;
    }

    const isWin = process.platform === 'win32';
    const localFfmpeg = path.join(this.binDir, isWin ? 'ffmpeg.exe' : 'ffmpeg');
    if (fs.existsSync(localFfmpeg) && this.isExecutableAvailable(localFfmpeg, ['-version'])) {
      this.resolvedFfmpeg = localFfmpeg;
      return this.resolvedFfmpeg;
    }

    if (this.isExecutableAvailable('ffmpeg', ['-version'])) {
      this.resolvedFfmpeg = 'ffmpeg';
      return this.resolvedFfmpeg;
    }

    if (typeof ffmpegStatic === 'string' && fs.existsSync(ffmpegStatic)) {
      this.resolvedFfmpeg = ffmpegStatic;
      return this.resolvedFfmpeg;
    }

    throw new Error('找不到 FFmpeg。請安裝系統 ffmpeg 或設定 FFMPEG_PATH 環境變數。');
  }

  async resolveYtdlp(): Promise<string> {
    if (this.resolvedYtdlp) return this.resolvedYtdlp;

    if (this.configuredYtdlp && this.isExecutableAvailable(this.configuredYtdlp)) {
      this.resolvedYtdlp = this.configuredYtdlp;
      return this.resolvedYtdlp;
    }

    const isWin = process.platform === 'win32';
    const localBin = path.join(this.binDir, isWin ? 'yt-dlp.exe' : 'yt-dlp');

    if (fs.existsSync(localBin) && this.isExecutableAvailable(localBin)) {
      this.resolvedYtdlp = localBin;
      return this.resolvedYtdlp;
    }

    if (this.isExecutableAvailable('yt-dlp')) {
      this.resolvedYtdlp = 'yt-dlp';
      return this.resolvedYtdlp;
    }

    // Auto-download standalone yt-dlp binary into data/bin/
    if (!this.downloadingYtdlp) {
      this.downloadingYtdlp = this.downloadYtdlpBinary(localBin);
    }
    this.resolvedYtdlp = await this.downloadingYtdlp;
    return this.resolvedYtdlp;
  }

  private async downloadYtdlpBinary(targetPath: string): Promise<string> {
    const platform = process.platform;
    const arch = process.arch;

    let assetName = 'yt-dlp_linux';
    if (platform === 'win32') {
      assetName = 'yt-dlp.exe';
    } else if (platform === 'darwin') {
      assetName = 'yt-dlp_macos';
    } else if (arch === 'arm64') {
      assetName = 'yt-dlp_linux_aarch64';
    }

    const downloadUrl = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${assetName}`;
    console.log(`[BinaryManager] 正在下載 yt-dlp (${assetName}) 至 ${targetPath}...`);

    const response = await fetch(downloadUrl, { redirect: 'follow' });
    if (!response.ok || !response.body) {
      throw new Error(`自動下載 yt-dlp 失敗 (HTTP ${response.status})，請手動安裝 yt-dlp 並設定 YTDLP_PATH。`);
    }

    const tempPath = `${targetPath}.part`;
    const fileStream = fs.createWriteStream(tempPath);
    await pipeline(Readable.fromWeb(response.body as never), fileStream);

    fs.renameSync(tempPath, targetPath);
    if (platform !== 'win32') {
      fs.chmodSync(targetPath, 0o755);
    }

    console.log(`[BinaryManager] yt-dlp 下載完成：${targetPath}`);
    return targetPath;
  }
}
