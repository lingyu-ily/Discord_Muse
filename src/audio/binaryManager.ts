import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import ffmpegStatic from 'ffmpeg-static';

export class BinaryManager {
  private resolvedYtdlp: string | null = null;
  private resolvedFfmpeg: string | null = null;
  private resolvedGoLibrespot: string | null = null;
  private downloadingYtdlp: Promise<string> | null = null;
  private downloadingGoLibrespot: Promise<string> | null = null;
  private readonly tmpDir: string;

  constructor(
    private readonly binDir: string,
    private readonly configuredYtdlp: string = '',
    private readonly configuredFfmpeg: string = '',
    private readonly configuredGoLibrespot: string = '',
  ) {
    fs.mkdirSync(this.binDir, { recursive: true });
    this.tmpDir = path.join(path.dirname(this.binDir), 'tmp');
    fs.mkdirSync(this.tmpDir, { recursive: true });
    this.cleanupStalePyInstallerDirs();
  }

  /**
   * Returns an environment object with TMPDIR/TEMP/TMP redirected to `data/tmp`.
   * Prevents PyInstaller-based yt-dlp_linux from failing with `decompression resulted in return code -1`
   * inside Pterodactyl / Calagopus containers where `/tmp` is a tiny or restricted tmpfs.
   */
  getYtdlpEnv(): NodeJS.ProcessEnv {
    fs.mkdirSync(this.tmpDir, { recursive: true });
    return {
      ...process.env,
      TMPDIR: this.tmpDir,
      TEMP: this.tmpDir,
      TMP: this.tmpDir,
    };
  }

  private cleanupStalePyInstallerDirs(): void {
    try {
      for (const name of fs.readdirSync(this.tmpDir)) {
        if (name.startsWith('_MEI')) {
          fs.rmSync(path.join(this.tmpDir, name), { recursive: true, force: true });
        }
      }
    } catch {
      // ignore cleanup errors
    }
  }

  private isExecutableAvailable(
    cmd: string,
    args: string[] = ['--version'],
    env: NodeJS.ProcessEnv = process.env,
  ): boolean {
    try {
      const res = spawnSync(cmd, args, { stdio: 'ignore', timeout: 15_000, env });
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

    const ytdlpEnv = this.getYtdlpEnv();

    if (this.configuredYtdlp && this.isExecutableAvailable(this.configuredYtdlp, ['--version'], ytdlpEnv)) {
      this.resolvedYtdlp = this.configuredYtdlp;
      return this.resolvedYtdlp;
    }

    const isWin = process.platform === 'win32';
    const localBin = path.join(this.binDir, isWin ? 'yt-dlp.exe' : 'yt-dlp');

    if (fs.existsSync(localBin) && this.isExecutableAvailable(localBin, ['--version'], ytdlpEnv)) {
      this.resolvedYtdlp = localBin;
      return this.resolvedYtdlp;
    }

    if (this.isExecutableAvailable('yt-dlp', ['--version'], ytdlpEnv)) {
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

  async resolveGoLibrespot(): Promise<string> {
    if (this.resolvedGoLibrespot) return this.resolvedGoLibrespot;

    if (
      this.configuredGoLibrespot &&
      this.isExecutableAvailable(this.configuredGoLibrespot, ['--version'])
    ) {
      this.resolvedGoLibrespot = this.configuredGoLibrespot;
      return this.resolvedGoLibrespot;
    }

    const isWin = process.platform === 'win32';
    const localBin = path.join(this.binDir, isWin ? 'go-librespot.exe' : 'go-librespot');

    if (fs.existsSync(localBin) && this.isExecutableAvailable(localBin, ['--version'])) {
      this.resolvedGoLibrespot = localBin;
      return this.resolvedGoLibrespot;
    }

    if (this.isExecutableAvailable('go-librespot', ['--version'])) {
      this.resolvedGoLibrespot = 'go-librespot';
      return this.resolvedGoLibrespot;
    }

    if (process.platform !== 'linux') {
      throw new Error(
        `找不到 go-librespot 執行檔，且自動下載僅支援 Linux（目前系統：${process.platform}）。請手動安裝並設定 GOLIBRESPOT_PATH。`,
      );
    }

    if (!this.downloadingGoLibrespot) {
      this.downloadingGoLibrespot = this.downloadGoLibrespotBinary(localBin);
    }
    try {
      this.resolvedGoLibrespot = await this.downloadingGoLibrespot;
      return this.resolvedGoLibrespot;
    } finally {
      this.downloadingGoLibrespot = null;
    }
  }

  private async downloadGoLibrespotBinary(targetPath: string): Promise<string> {
    const arch = process.arch;
    let assetName: string;
    if (arch === 'arm64') {
      assetName = 'go-librespot_linux_arm64.tar.gz';
    } else if (arch === 'x64') {
      assetName = 'go-librespot_linux_x86_64.tar.gz';
    } else {
      throw new Error(`不支援自動下載 go-librespot 的 CPU 架構：${arch}，請手動設定 GOLIBRESPOT_PATH。`);
    }

    const downloadUrl = `https://github.com/devgianlu/go-librespot/releases/latest/download/${assetName}`;
    console.log(`[BinaryManager] 正在下載 go-librespot (${assetName})...`);

    const response = await fetch(downloadUrl, {
      redirect: 'follow',
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok || !response.body) {
      throw new Error(
        `自動下載 go-librespot 失敗 (HTTP ${response.status})，請手動安裝並設定 GOLIBRESPOT_PATH。`,
      );
    }

    const archivePath = path.join(this.tmpDir, `${assetName}.${Date.now()}.part`);
    const extractDir = path.join(this.tmpDir, `go-librespot-extract-${Date.now()}`);
    fs.mkdirSync(extractDir, { recursive: true });

    try {
      const fileStream = fs.createWriteStream(archivePath);
      await pipeline(Readable.fromWeb(response.body as never), fileStream);

      const tarRes = spawnSync('tar', ['-xzf', archivePath, '-C', extractDir], {
        stdio: 'pipe',
        timeout: 30_000,
      });
      if (tarRes.status !== 0) {
        const stderr = tarRes.stderr?.toString('utf8').trim() || '未知錯誤';
        throw new Error(`解壓 go-librespot 失敗：${stderr}`);
      }

      const extractedBin = path.join(extractDir, 'go-librespot');
      if (!fs.existsSync(extractedBin)) {
        throw new Error('下載的 go-librespot 封裝內找不到 go-librespot 執行檔。');
      }

      fs.copyFileSync(extractedBin, targetPath);
      fs.chmodSync(targetPath, 0o755);
      console.log(`[BinaryManager] go-librespot 下載並安裝完成：${targetPath}`);
      return targetPath;
    } finally {
      try {
        fs.rmSync(archivePath, { force: true });
        fs.rmSync(extractDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  }
}
