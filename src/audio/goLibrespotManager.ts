import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type { AppDatabase } from '../db/repositories.js';
import type {
  SpotifyAuthMode,
  SpotifyDaemonState,
  SpotifyDaemonStatus,
  SpotifyPlaybackMode,
} from '../types/music.js';
import type { BinaryManager } from './binaryManager.js';
import { GoLibrespotClient } from './goLibrespotClient.js';

export interface GoLibrespotManagerConfig {
  enabled: boolean;
  spotifyDir: string;
  spotifyCacheDir: string;
  deviceName: string;
  bitrate: 96 | 160 | 320;
  daemonPort: number;
  authMode: SpotifyAuthMode;
  platform?: NodeJS.Platform;
}

export interface ParsedDeviceAuthInfo {
  pairingUrl: string | null;
  pairingCode: string | null;
}

/**
 * Extracts headless OAuth / device_auth URL and pairing code from go-librespot logs.
 */
export function parseDeviceAuthLogLine(line: string): ParsedDeviceAuthInfo | null {
  const clean = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
  if (!clean) return null;

  const urlMatch = clean.match(/https:\/\/(?:accounts\.spotify\.com|spotify\.com)\/[^\s"'<>]+/i);
  const codeMatch =
    clean.match(/(?:code|enter(?:\s+the)?\s+code)\s*[:=]\s*([A-Z0-9-]{4,16})/i) ??
    clean.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/);

  if (!urlMatch && !codeMatch) return null;
  return {
    pairingUrl: urlMatch ? urlMatch[0].replace(/[.,;)]+$/, '') : null,
    pairingCode: codeMatch ? codeMatch[1] : null,
  };
}

export interface ParsedTrackLoadError {
  uri: string;
  code: number | null;
  message: string;
}

/**
 * Extracts per-track audio key refusal / unplayable warnings from go-librespot logs.
 */
export function parseTrackLoadErrorLogLine(line: string): ParsedTrackLoadError | null {
  const clean = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
  if (!clean) return null;
  if (!/(?:skipping track|current track unplayable|failed load)/i.test(clean)) {
    return null;
  }
  const uriMatch = clean.match(/spotify:(?:track|episode):[A-Za-z0-9]{22}/i);
  if (!uriMatch) return null;
  const codeMatch = clean.match(/(?:aes key with code|audio key \(code)\s*(\d+)/i);
  const code = codeMatch ? Number.parseInt(codeMatch[1], 10) : null;
  return {
    uri: uriMatch[0],
    code: Number.isFinite(code) ? code : null,
    message:
      code !== null
        ? `Spotify 拒絕提供此曲目的音訊金鑰 (code ${code})`
        : 'Spotify 無法載入此曲目',
  };
}

/**
 * Generates YAML config for `go-librespot` using dedicated Spotify cache directory & FIFO pipe output.
 */
export function buildGoLibrespotConfigYaml(params: {
  deviceName: string;
  bitrate: 96 | 160 | 320;
  fifoPath: string;
  daemonPort: number;
  authMode: SpotifyAuthMode;
  cacheEnabled: boolean;
  cacheMaxSizeMb: number;
  cacheDir: string;
}): string {
  const esc = (v: string) => JSON.stringify(v);
  const cacheSizeLimit = `${Math.max(64, Math.round(params.cacheMaxSizeMb))}MB`;
  const credBlock =
    params.authMode === 'zeroconf'
      ? `credentials:\n  type: "zeroconf"\n  zeroconf:\n    persist_credentials: true`
      : `credentials:\n  type: "device_auth"\n  zeroconf:\n    persist_credentials: true`;

  return [
    `device_name: ${esc(params.deviceName)}`,
    `device_type: "speaker"`,
    `bitrate: ${params.bitrate}`,
    `disable_autoplay: true`,
    `audio_backend: "pipe"`,
    `audio_output_pipe: ${esc(params.fifoPath)}`,
    `audio_output_pipe_format: "s16le"`,
    `audio_output_pipe_wait_for_reader: false`,
    `zeroconf_enabled: true`,
    `cache:`,
    `  enabled: ${params.cacheEnabled ? 'true' : 'false'}`,
    `  dir: ${esc(params.cacheDir)}`,
    `  size_limit: ${esc(cacheSizeLimit)}`,
    `metadata:`,
    `  enabled: true`,
    `search:`,
    `  enabled: true`,
    `server:`,
    `  enabled: true`,
    `  address: "127.0.0.1"`,
    `  port: ${params.daemonPort}`,
    credBlock,
    '',
  ].join('\n');
}

/**
 * Persistent PCM bridge reading from a continuous upstream Readable (Unix FIFO or mock stream)
 * and forwarding chunks with backpressure to the active guild's Writable sink.
 * When no sink is attached, stray bytes are drained safely so `go-librespot` never hits EPIPE.
 */
export class SpotifyPcmBridge {
  private source: Readable | null = null;
  private activeSink: Writable | null = null;
  private pausedForBackpressure = false;
  private readonly onDataBound: (chunk: Buffer) => void;
  private readonly onDrainBound: () => void;
  private readonly onSinkCloseBound: () => void;

  constructor(initialSource?: Readable) {
    this.onDataBound = (chunk: Buffer) => this.handleChunk(chunk);
    this.onDrainBound = () => this.handleSinkDrain();
    this.onSinkCloseBound = () => {
      this.detachSink();
    };
    if (initialSource) {
      this.setSource(initialSource);
    }
  }

  setSource(stream: Readable): void {
    this.clearSource();
    this.source = stream;
    stream.on('data', this.onDataBound);
    stream.on('error', (err) => {
      console.warn('[SpotifyPcmBridge] FIFO 串流讀取錯誤:', (err as Error).message);
    });
  }

  clearSource(): void {
    if (!this.source) return;
    this.source.off('data', this.onDataBound);
    try {
      this.source.destroy();
    } catch {
      // ignore
    }
    this.source = null;
    this.pausedForBackpressure = false;
  }

  attachSink(sink: Writable): void {
    if (this.activeSink === sink) return;
    this.detachSink();
    this.activeSink = sink;
    sink.on('drain', this.onDrainBound);
    sink.once('close', this.onSinkCloseBound);
    sink.once('error', this.onSinkCloseBound);
    if (this.pausedForBackpressure && this.source) {
      this.pausedForBackpressure = false;
      this.source.resume();
    }
  }

  detachSink(expectedSink?: Writable): void {
    if (!this.activeSink) return;
    if (expectedSink && this.activeSink !== expectedSink) return;
    const prev = this.activeSink;
    this.activeSink = null;
    prev.off('drain', this.onDrainBound);
    prev.off('close', this.onSinkCloseBound);
    prev.off('error', this.onSinkCloseBound);
    if (this.pausedForBackpressure && this.source) {
      this.pausedForBackpressure = false;
      this.source.resume();
    }
  }

  hasActiveSink(): boolean {
    return this.activeSink !== null;
  }

  private handleChunk(chunk: Buffer): void {
    if (!this.activeSink || this.activeSink.destroyed || this.activeSink.writableEnded) {
      // Safely discard idle/trailing bytes so upstream FIFO writer never stalls or hits EPIPE
      return;
    }
    try {
      const ok = this.activeSink.write(chunk);
      if (!ok && this.source && !this.pausedForBackpressure) {
        this.pausedForBackpressure = true;
        this.source.pause();
      }
    } catch {
      this.detachSink();
    }
  }

  private handleSinkDrain(): void {
    if (this.pausedForBackpressure && this.source) {
      this.pausedForBackpressure = false;
      this.source.resume();
    }
  }

  dispose(): void {
    this.detachSink();
    this.clearSource();
  }
}

export class GoLibrespotManager extends EventEmitter {
  public readonly client: GoLibrespotClient;
  public readonly pcmBridge = new SpotifyPcmBridge();

  private readonly platform: NodeJS.Platform;
  private readonly fifoPath: string;
  private readonly configPath: string;
  private readonly credentialsPath: string;

  private proc: ChildProcess | null = null;
  private fifoSocket: net.Socket | null = null;
  private stopping = false;
  private fatalAuthError: string | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;

  private state: SpotifyDaemonState = 'disabled';
  private pairingUrl: string | null = null;
  private pairingCode: string | null = null;
  private accountUsername: string | null = null;
  private lastError: string | null = null;
  private activeGuildId: string | null = null;
  private activeMode: SpotifyPlaybackMode = 'idle';

  constructor(
    private readonly db: AppDatabase,
    private readonly binaries: BinaryManager,
    private readonly cfg: GoLibrespotManagerConfig,
  ) {
    super();
    this.platform = cfg.platform ?? process.platform;
    this.fifoPath = path.join(cfg.spotifyDir, 'audio.fifo');
    this.configPath = path.join(cfg.spotifyDir, 'config.yml');
    this.credentialsPath = path.join(cfg.spotifyDir, 'credentials.json');
    this.client = new GoLibrespotClient({
      baseUrl: `http://127.0.0.1:${cfg.daemonPort}`,
    });

    fs.mkdirSync(cfg.spotifyDir, { recursive: true });
    fs.mkdirSync(cfg.spotifyCacheDir, { recursive: true });

    if (!cfg.enabled) {
      this.state = 'disabled';
    } else if (!this.isPlatformSupported()) {
      this.state = 'unsupported_os';
      this.lastError = `Spotify 直連音訊 (FIFO) 需要 Linux 或 macOS 環境（目前系統：${this.platform}）。`;
    }
  }

  isPlatformSupported(): boolean {
    return this.platform === 'linux' || this.platform === 'darwin';
  }

  isReady(): boolean {
    return this.state === 'ready';
  }

  getFifoPath(): string {
    return this.fifoPath;
  }

  getConfigPath(): string {
    return this.configPath;
  }

  setActiveSessionMeta(guildId: string | null, mode: SpotifyPlaybackMode): void {
    this.activeGuildId = guildId;
    this.activeMode = mode;
    this.emitStatus();
  }

  getStatus(): SpotifyDaemonStatus {
    return {
      enabled: this.cfg.enabled,
      supportedPlatform: this.isPlatformSupported(),
      state: this.state,
      deviceName: this.cfg.deviceName,
      authMode: this.cfg.authMode,
      bitrate: this.cfg.bitrate,
      pairingUrl: this.pairingUrl,
      pairingCode: this.pairingCode,
      accountUsername: this.accountUsername,
      lastError: this.lastError,
      activeGuildId: this.activeGuildId,
      activeMode: this.activeMode,
    };
  }

  writeConfigFile(): string {
    const globalSettings = this.db.getGlobalSettings();
    const yaml = buildGoLibrespotConfigYaml({
      deviceName: this.cfg.deviceName,
      bitrate: this.cfg.bitrate,
      fifoPath: this.fifoPath,
      daemonPort: this.cfg.daemonPort,
      authMode: this.cfg.authMode,
      cacheEnabled: globalSettings.spotifyCacheEnabled,
      cacheMaxSizeMb: globalSettings.spotifyCacheMaxSizeMb,
      cacheDir: this.cfg.spotifyCacheDir,
    });
    fs.mkdirSync(this.cfg.spotifyDir, { recursive: true });
    fs.mkdirSync(this.cfg.spotifyCacheDir, { recursive: true });
    fs.writeFileSync(this.configPath, yaml, 'utf8');
    return yaml;
  }

  private ensureFifoAndOpenReader(): void {
    if (!this.isPlatformSupported()) return;

    try {
      if (fs.existsSync(this.fifoPath)) {
        const st = fs.lstatSync(this.fifoPath);
        if (!st.isFIFO()) {
          fs.unlinkSync(this.fifoPath);
        }
      }
      if (!fs.existsSync(this.fifoPath)) {
        const res = spawnSync('mkfifo', [this.fifoPath], { stdio: 'pipe', timeout: 5_000 });
        if (res.status !== 0) {
          throw new Error(res.stderr?.toString('utf8').trim() || 'mkfifo 執行失敗');
        }
      }

      // Open O_RDWR | O_NONBLOCK and wrap in net.Socket (libuv uv_pipe_t / epoll)
      // so empty FIFO never triggers EAGAIN crashes like fs.createReadStream, and EOF never fires when writer pauses
      const flags = fs.constants.O_RDWR | fs.constants.O_NONBLOCK;
      this.closeFifoReader();
      const fd = fs.openSync(this.fifoPath, flags);
      try {
        const socket = new net.Socket({ fd, readable: true, writable: false });
        this.fifoSocket = socket;
        this.pcmBridge.setSource(socket);
      } catch (socketErr) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
        throw socketErr;
      }
    } catch (err) {
      throw new Error(`無法建立或開啟 Spotify FIFO 管線 (${this.fifoPath})：${(err as Error).message}`);
    }
  }

  private closeFifoReader(): void {
    this.pcmBridge.clearSource();
    if (this.fifoSocket) {
      try {
        if (!this.fifoSocket.destroyed) {
          this.fifoSocket.destroy();
        }
      } catch {
        // ignore
      }
      this.fifoSocket = null;
    }
  }

  async start(): Promise<void> {
    if (!this.cfg.enabled) {
      this.state = 'disabled';
      this.emitStatus();
      return;
    }
    if (!this.isPlatformSupported()) {
      this.state = 'unsupported_os';
      this.lastError = `Spotify 直連音訊 (FIFO) 需要 Linux 或 macOS 環境（目前系統：${this.platform}）。`;
      this.emitStatus();
      return;
    }
    if (this.proc && !this.proc.killed) {
      return;
    }

    this.stopping = false;
    this.fatalAuthError = null;
    this.state = 'starting';
    this.lastError = null;
    this.pairingUrl = null;
    this.pairingCode = null;
    this.emitStatus();

    try {
      const bin = await this.binaries.resolveGoLibrespot();
      this.writeConfigFile();
      this.ensureFifoAndOpenReader();

      const child = spawn(bin, ['--config_dir', this.cfg.spotifyDir], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.proc = child;

      const handleOutput = (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        for (const rawLine of text.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line) continue;
          if (/TravelRestriction/i.test(line)) {
            this.fatalAuthError =
              'Spotify 拒絕登入（TravelRestriction）：請確認配對的帳號為 Spotify Premium，且伺服器對外 IP 位於 Spotify 支援地區。';
          } else if (/PremiumAccountRequired/i.test(line)) {
            this.fatalAuthError =
              'Spotify 拒絕登入（PremiumAccountRequired）：直連播放僅支援 Spotify Premium 帳號，請清除憑證後改用 Premium 帳號登入。';
          } else if (/BadCredentials|INVALID_CREDENTIALS/i.test(line)) {
            this.fatalAuthError =
              'Spotify 登入憑證無效或已過期，請點擊「清除憑證重登」重新完成裝置授權。';
          }
          const trackErr = parseTrackLoadErrorLogLine(line);
          if (trackErr) {
            this.emit('trackLoadError', trackErr);
          }
          const parsed = parseDeviceAuthLogLine(line);
          if (parsed) {
            if (parsed.pairingUrl) this.pairingUrl = parsed.pairingUrl;
            if (parsed.pairingCode) this.pairingCode = parsed.pairingCode;
            if (this.state !== 'ready') {
              this.state = 'awaiting_auth';
              this.emitStatus();
            }
            console.log(`[Spotify Auth] ${line}`);
          } else if (/error|fatal|failed|warning/i.test(line)) {
            console.warn(`[go-librespot] ${line}`);
          }
        }
      };

      child.stdout?.on('data', handleOutput);
      child.stderr?.on('data', handleOutput);

      child.on('error', (err) => {
        if (this.proc !== child) return;
        this.state = 'error';
        this.lastError = `啟動 go-librespot 失敗：${err.message}`;
        this.emitStatus();
      });

      child.on('exit', (code, signal) => {
        if (this.proc !== child) return;
        this.proc = null;
        this.client.stopEvents();
        if (this.stopping) return;

        this.state = 'error';
        if (this.fatalAuthError) {
          this.lastError = this.fatalAuthError;
          this.emitStatus();
          console.warn(`[go-librespot] ${this.lastError}（已停止自動重試，請修正後點擊重啟引擎或清除憑證重登）`);
          return;
        }

        this.lastError = `go-librespot 意外中止 (code=${code ?? 'null'}, signal=${signal ?? 'none'})，將在 5 秒後嘗試重啟。`;
        this.emitStatus();
        console.warn(`[go-librespot] ${this.lastError}`);

        if (this.restartTimer) clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          if (!this.stopping) void this.start();
        }, 5_000);
        this.restartTimer.unref?.();
      });

      this.startStatusPolling();
    } catch (err) {
      this.state = 'error';
      this.lastError = (err as Error).message;
      this.emitStatus();
      console.warn(`[go-librespot] 啟動失敗：${this.lastError}`);
    }
  }

  private startStatusPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => {
      void this.probeStatus();
    }, 2_500);
    this.pollTimer.unref?.();
    void this.probeStatus();
  }

  private async probeStatus(): Promise<void> {
    if (!this.proc || this.stopping) return;
    try {
      const st = await this.client.getStatus(2_000);
      const prevState = this.state;
      const prevUser = this.accountUsername;

      if (st && (st.username || st.device_id)) {
        this.accountUsername = st.username || this.accountUsername;
        this.pairingUrl = null;
        this.pairingCode = null;
        this.lastError = null;
        this.state = 'ready';
        if (!this.client.isEventStreamConnected()) {
          this.client.startEvents();
        }
        if (prevState !== 'ready' || prevUser !== this.accountUsername) {
          console.log(
            `[Spotify] go-librespot 已連線就緒（裝置：${this.cfg.deviceName}${this.accountUsername ? `，帳號：${this.accountUsername}` : ''}）`,
          );
          this.emitStatus();
        }
      }
    } catch {
      // Daemon still booting or waiting for device_auth login
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.client.stopEvents();

    const child = this.proc;
    this.proc = null;
    if (child && !child.killed) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }, 3_000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          child.kill('SIGTERM');
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }

    this.closeFifoReader();
    if (this.cfg.enabled && this.isPlatformSupported()) {
      this.state = 'starting';
    }
    this.emitStatus();
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  async applyCacheSettings(): Promise<void> {
    this.writeConfigFile();
    if (this.cfg.enabled && this.isPlatformSupported() && this.proc) {
      await this.restart();
    }
  }

  async resetCredentials(): Promise<void> {
    await this.stop();
    for (const candidate of [
      this.credentialsPath,
      path.join(this.cfg.spotifyDir, 'credentials'),
    ]) {
      try {
        if (fs.existsSync(candidate)) {
          fs.rmSync(candidate, { recursive: true, force: true });
        }
      } catch {
        // ignore
      }
    }
    this.accountUsername = null;
    this.pairingUrl = null;
    this.pairingCode = null;
    this.lastError = null;
    await this.start();
  }

  private emitStatus(): void {
    this.emit('statusChange', this.getStatus());
  }
}
