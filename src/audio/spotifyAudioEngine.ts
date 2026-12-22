import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type {
  CredentialsResult,
  LibrespotSession,
  ResolveAudioFileResult,
  SessionTokens,
} from '@sonn-audio/node-librespot';
import type { SpotifyDaemonState, SpotifyDaemonStatus } from '../types/music.js';
import type { AudioDownloader } from './cacheManager.js';
import { toSpotifyUri } from './playlistUrl.js';

/** Fixed Spotify AES-128-CTR initial vector used for encrypted Ogg/MP3 audio CDN files. */
export const SPOTIFY_AUDIO_IV = Buffer.from('72e067fbddcbcf77ebe8bc643f630d93', 'hex');

/** Default Spotify Desktop public PKCE OAuth Client ID (same as upstream librespot). */
export const DEFAULT_SPOTIFY_CLIENT_ID = '65b708073fc0480ea92a077233ca87bd';
export const DEFAULT_SPOTIFY_REDIRECT_URI = 'http://127.0.0.1:8898/login';
const SPOTIFY_OGG_MAGIC = Buffer.from('OggS', 'ascii');
const VORBIS_IDENT_MAGIC = Buffer.from('\x01vorbis', 'binary');
const SPOTIFY_OGG_DEFAULT_HEADER_OFFSET = 0xa7; // 167 bytes
const SPOTIFY_OGG_PREFIX_PROBE_BYTES = 4096;

const SPOTIFY_OAUTH_SCOPES = [
  'streaming',
  'playlist-read-private',
  'playlist-read-collaborative',
  'user-library-read',
].join(' ');

export interface SpotifyContextTrack {
  uri: string;
  name?: string;
  title?: string;
  artist_names?: string[];
  artists?: Array<{ name?: string } | string>;
  album_name?: string;
  album_cover_url?: string;
  cover_url?: string;
  duration?: number;
  duration_ms?: number;
}

export interface SpotifyCatalogClient {
  getContextTracks(uri: string, timeoutMs?: number): Promise<SpotifyContextTrack[]>;
  searchTracks(query: string, limit?: number, timeoutMs?: number): Promise<SpotifyContextTrack[]>;
}

export interface LibrespotBinding {
  createSessionWithCredentials(
    credentialsPathOrJson: string,
    deviceName?: string | null,
    cacheDir?: string | null,
    cacheSizeLimitMb?: number | null,
  ): Promise<LibrespotSession>;
  loginWithAccessToken(accessToken: string, deviceName?: string): Promise<CredentialsResult>;
  setLogLevel?(level: string): void;
}

export interface SpotifyAudioEngineConfig {
  enabled: boolean;
  spotifyDir: string;
  bitrate: 96 | 160 | 320;
  clientId?: string;
  redirectUri?: string;
  enableLocalCallbackServer?: boolean;
  minRequestSpacingMs?: number;
  retryBackoffMs?: number[];
  audioKeyCircuitCooldownMs?: number;
  bindingLoader?: () => Promise<LibrespotBinding>;
  fetchImpl?: typeof fetch;
}

interface PendingPkceAuth {
  state: string;
  codeVerifier: string;
  authUrl: string;
  createdAt: number;
}

interface StoredCredentialsMeta {
  username?: string;
}

function toBase64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Parses a pasted OAuth redirect URL, query string, or bare authorization code.
 */
export function parseOAuthCallbackInput(rawInput: string): { code: string; state: string | null } {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('請輸入 Spotify 授權回呼網址或授權碼。');
  }

  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error('回呼網址格式無效，請完整複製瀏覽器網址列內容。');
    }
    const oauthErr = parsed.searchParams.get('error');
    if (oauthErr) {
      throw new Error(`Spotify 授權遭到拒絕或取消 (${oauthErr})。`);
    }
    const code = parsed.searchParams.get('code')?.trim();
    if (!code) {
      throw new Error('回呼網址中找不到 code 參數，請確認已完整複製導向後的網址。');
    }
    return { code, state: parsed.searchParams.get('state')?.trim() || null };
  }

  if (trimmed.includes('code=')) {
    const query = trimmed.startsWith('?') ? trimmed.slice(1) : trimmed;
    const params = new URLSearchParams(query);
    const code = params.get('code')?.trim();
    if (code) {
      return { code, state: params.get('state')?.trim() || null };
    }
  }

  if (/\s/.test(trimmed)) {
    throw new Error('無法辨識授權碼格式，請貼上完整回呼網址或純授權碼。');
  }
  return { code: trimmed, state: null };
}

/**
 * Locates the start of the real Ogg Vorbis BOS page in a decrypted Spotify OGG stream.
 *
 * IMPORTANT: Spotify prepends a custom 167-byte (`0xa7`) placeholder Ogg page at offset 0
 * whose first 4 bytes are ALSO `OggS` (carrying ReplayGain/metadata rather than Vorbis audio).
 * We must search starting at `0xa7` (167) so we strip the placeholder page and align cleanly
 * to the real Vorbis BOS page (`OggS` + `\x01vorbis`).
 * Returns `-1` if no valid Ogg page is found (indicating bad decryption key/IV or corrupt payload).
 */
export function findOggHeaderOffset(decryptedPrefix: Buffer): number {
  if (decryptedPrefix.length >= SPOTIFY_OGG_DEFAULT_HEADER_OFFSET + 4) {
    const afterPlaceholder = decryptedPrefix.indexOf(
      SPOTIFY_OGG_MAGIC,
      SPOTIFY_OGG_DEFAULT_HEADER_OFFSET,
    );
    if (afterPlaceholder >= 0) {
      return afterPlaceholder;
    }
  }

  // Fallback only if the buffer already starts with a real Vorbis BOS page (no Spotify placeholder)
  const firstOgg = decryptedPrefix.indexOf(SPOTIFY_OGG_MAGIC);
  if (
    firstOgg >= 0 &&
    decryptedPrefix.indexOf(VORBIS_IDENT_MAGIC, firstOgg) >= 0 &&
    decryptedPrefix.indexOf(VORBIS_IDENT_MAGIC, firstOgg) - firstOgg < 64
  ) {
    return firstOgg;
  }

  return -1;
}

/**
 * Checks whether an on-disk Spotify `.ogg` cache file is missing a valid OggS header
 * or still contains Spotify's unstripped 167-byte (`0xa7`) placeholder header.
 */
export function isInvalidCachedSpotifyOgg(filePath: string): boolean {
  if (!filePath.toLowerCase().endsWith('.ogg')) return false;
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(512);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead < 35) return true;
    const slice = buf.subarray(0, bytesRead);
    if (slice.subarray(0, 4).compare(SPOTIFY_OGG_MAGIC) !== 0) {
      return true;
    }
    const vorbisIdx = slice.indexOf(VORBIS_IDENT_MAGIC);
    const secondOggAtA7 =
      bytesRead >= SPOTIFY_OGG_DEFAULT_HEADER_OFFSET + 4 &&
      slice
        .subarray(SPOTIFY_OGG_DEFAULT_HEADER_OFFSET, SPOTIFY_OGG_DEFAULT_HEADER_OFFSET + 4)
        .compare(SPOTIFY_OGG_MAGIC) === 0;
    // Unstripped Spotify file has placeholder OggS at 0, real OggS at 0xa7, and no `\x01vorbis` near offset 0
    if (secondOggAtA7 && (vorbisIdx < 0 || vorbisIdx >= SPOTIFY_OGG_DEFAULT_HEADER_OFFSET)) {
      return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function extensionForSpotifyFormat(format: string): string {
  const upper = format.toUpperCase();
  if (upper.includes('MP3')) return '.mp3';
  if (upper.includes('FLAC')) return '.flac';
  if (upper.includes('AAC') || upper.includes('MP4')) return '.m4a';
  return '.ogg';
}

function isRetryableAudioKeyError(err: unknown): boolean {
  const msg = String((err as Error)?.message ?? err).toLowerCase();
  return (
    msg.includes('audio_key') ||
    msg.includes('audio key') ||
    msg.includes('aeskey') ||
    msg.includes('code 2') ||
    msg.includes('rate') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('temporarily')
  );
}

/**
 * Streams an encrypted Spotify CDN audio file, decrypts it via AES-128-CTR on the fly,
 * strips Spotify's custom OGG header if applicable, and atomically writes the playable audio file.
 */
export async function decryptSpotifyAudioToFile(params: {
  cdnUrl: string;
  keyHex: string;
  format: string;
  cacheDir: string;
  trackKey: string;
  onProgress?: (percent: number) => void;
  fetchImpl?: typeof fetch;
}): Promise<{ filePath: string; fileSizeBytes: number }> {
  const { cdnUrl, keyHex, format, cacheDir, trackKey, onProgress } = params;
  const fetchImpl = params.fetchImpl ?? fetch;

  const key = Buffer.from(keyHex.trim(), 'hex');
  if (key.length !== 16) {
    throw new Error(`Spotify 音訊金鑰長度無效（預期 16 bytes，實際 ${key.length} bytes）`);
  }

  fs.mkdirSync(cacheDir, { recursive: true });
  const ext = extensionForSpotifyFormat(format);
  const needsOggHeaderStrip = ext === '.ogg';
  const safeName = trackKey.replace(/[^a-zA-Z0-9_-]/g, '_');
  const tempPath = path.join(cacheDir, `${safeName}.${Date.now()}.dl${ext}`);
  const finalPath = path.join(cacheDir, `${safeName}${ext}`);

  const response = await fetchImpl(cdnUrl, {
    signal: AbortSignal.timeout(90_000),
  });
  if (!response.ok || !response.body) {
    throw new Error(`Spotify CDN 下載失敗 (HTTP ${response.status})`);
  }

  const totalBytes = Number(response.headers.get('content-length') ?? 0);
  const decipher = crypto.createDecipheriv('aes-128-ctr', key, SPOTIFY_AUDIO_IV);
  const outStream = fs.createWriteStream(tempPath);

  let receivedEncrypted = 0;
  let lastReportedPct = 0;
  let headerStripped = !needsOggHeaderStrip;
  let prefixChunks: Buffer[] = [];
  let prefixLength = 0;

  const writeChunk = async (buf: Buffer): Promise<void> => {
    if (buf.length === 0) return;
    if (!outStream.write(buf)) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = () => {
          cleanup();
          resolve();
        };
        const onError = (err: Error) => {
          cleanup();
          reject(err);
        };
        const cleanup = () => {
          outStream.off('drain', onDrain);
          outStream.off('error', onError);
        };
        outStream.once('drain', onDrain);
        outStream.once('error', onError);
      });
    }
  };

  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      const encryptedBuf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      receivedEncrypted += encryptedBuf.length;
      const decrypted = decipher.update(encryptedBuf);

      if (!headerStripped) {
        prefixChunks.push(decrypted);
        prefixLength += decrypted.length;
        // Buffer enough bytes to skip Spotify's 0xa7 placeholder and locate the real OggS BOS page
        if (prefixLength >= SPOTIFY_OGG_PREFIX_PROBE_BYTES) {
          const combined = Buffer.concat(prefixChunks, prefixLength);
          const offset = findOggHeaderOffset(combined);
          if (offset < 0) {
            throw new Error(
              `Spotify OGG 解密標頭驗證失敗（於 offset 0xa7 後找不到有效 OggS 頁，format=${format}）`,
            );
          }
          headerStripped = true;
          prefixChunks = [];
          prefixLength = 0;
          await writeChunk(combined.subarray(offset));
        }
      } else {
        await writeChunk(decrypted);
      }

      if (onProgress && totalBytes > 0) {
        const pct = Math.max(1, Math.min(99, Math.round((receivedEncrypted / totalBytes) * 100)));
        if (pct > lastReportedPct) {
          lastReportedPct = pct;
          onProgress(pct);
        }
      }
    }

    const tail = decipher.final();
    if (!headerStripped) {
      if (tail.length > 0) {
        prefixChunks.push(tail);
        prefixLength += tail.length;
      }
      if (prefixLength > 0) {
        const combined = Buffer.concat(prefixChunks, prefixLength);
        const offset = findOggHeaderOffset(combined);
        if (offset < 0) {
          throw new Error(
            `Spotify OGG 解密標頭驗證失敗（檔案長度 ${combined.length} bytes，找不到有效 OggS 頁，format=${format}）`,
          );
        }
        await writeChunk(combined.subarray(offset));
      }
      headerStripped = true;
    } else if (tail.length > 0) {
      await writeChunk(tail);
    }

    await new Promise<void>((resolve, reject) => {
      outStream.once('error', reject);
      outStream.once('close', () => resolve());
      outStream.end();
    });

    const stat = fs.statSync(tempPath);
    if (stat.size <= 0) {
      throw new Error('Spotify 音訊解密完成但輸出檔案為空');
    }

    // Remove older cached file for the same trackKey if extension changed
    for (const existing of fs.readdirSync(cacheDir)) {
      if (existing.startsWith(`${safeName}.`) && path.join(cacheDir, existing) !== tempPath) {
        try {
          fs.unlinkSync(path.join(cacheDir, existing));
        } catch {
          // ignore
        }
      }
    }

    fs.renameSync(tempPath, finalPath);
    onProgress?.(100);
    return { filePath: finalPath, fileSizeBytes: stat.size };
  } catch (err) {
    prefixChunks = [];
    prefixLength = 0;
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
    try {
      outStream.destroy();
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Pure-TypeScript Spotify native audio download & catalog engine powered by `@sonn-audio/node-librespot`.
 *
 * Intentionally NEVER invokes Spotify Connect / Spirc host APIs so it never hijacks or interrupts
 * the user's active Spotify playback state on phones, desktops, or speakers.
 */
export class SpotifyAudioEngine extends EventEmitter implements AudioDownloader, SpotifyCatalogClient {
  private readonly credentialsPath: string;
  private readonly legacyStatePath: string;
  private readonly clientId: string;
  private readonly redirectUri: string;
  private readonly enableLocalCallbackServer: boolean;
  private readonly minRequestSpacingMs: number;
  private readonly retryBackoffMs: number[];
  private readonly audioKeyCircuitCooldownMs: number;
  private readonly bindingLoader: () => Promise<LibrespotBinding>;
  private readonly fetchImpl: typeof fetch;

  private binding: LibrespotBinding | null = null;
  private session: LibrespotSession | null = null;
  private pendingAuth: PendingPkceAuth | null = null;
  private callbackServer: http.Server | null = null;

  private state: SpotifyDaemonState = 'disabled';
  private accountUsername: string | null = null;
  private lastError: string | null = null;
  private lastRequestAt = 0;
  private cooldownUntil = 0;
  private precacheCooldownUntil = 0;
  private consecutiveAudioKeyFailures = 0;
  private downloadChain: Promise<unknown> = Promise.resolve();
  private getQueueCounts: () => { activeDownloads: number; pendingDownloads: number } = () => ({
    activeDownloads: 0,
    pendingDownloads: 0,
  });

  constructor(private readonly cfg: SpotifyAudioEngineConfig) {
    super();
    this.credentialsPath = path.join(cfg.spotifyDir, 'credentials.json');
    this.legacyStatePath = path.join(cfg.spotifyDir, 'state.json');
    this.clientId = cfg.clientId?.trim() || DEFAULT_SPOTIFY_CLIENT_ID;
    this.redirectUri = cfg.redirectUri?.trim() || DEFAULT_SPOTIFY_REDIRECT_URI;
    this.enableLocalCallbackServer = cfg.enableLocalCallbackServer ?? true;
    this.minRequestSpacingMs = cfg.minRequestSpacingMs ?? 2_000;
    this.retryBackoffMs = cfg.retryBackoffMs ?? [4_000];
    this.audioKeyCircuitCooldownMs = cfg.audioKeyCircuitCooldownMs ?? 30_000;
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.bindingLoader =
      cfg.bindingLoader ??
      (async () => {
        const mod = await import('@sonn-audio/node-librespot');
        return mod as unknown as LibrespotBinding;
      });

    fs.mkdirSync(cfg.spotifyDir, { recursive: true });
    if (!cfg.enabled) {
      this.state = 'disabled';
    }
  }

  setQueueCountsProvider(provider: () => { activeDownloads: number; pendingDownloads: number }): void {
    this.getQueueCounts = provider;
  }

  isReady(): boolean {
    return this.state === 'ready' && this.session !== null;
  }

  getStatus(): SpotifyDaemonStatus {
    const counts = this.getQueueCounts();
    return {
      enabled: this.cfg.enabled,
      state: this.state,
      bitrate: this.cfg.bitrate,
      authUrl: this.state === 'awaiting_auth' ? (this.pendingAuth?.authUrl ?? null) : null,
      accountUsername: this.accountUsername,
      lastError: this.lastError,
      activeDownloads: counts.activeDownloads,
      pendingDownloads: counts.pendingDownloads,
    };
  }

  private async loadBinding(): Promise<LibrespotBinding> {
    if (this.binding) return this.binding;
    const loaded = await this.bindingLoader();
    try {
      loaded.setLogLevel?.('warn');
    } catch {
      // ignore log level errors
    }
    this.binding = loaded;
    return loaded;
  }

  private readStoredUsername(): string | null {
    try {
      if (!fs.existsSync(this.credentialsPath)) return null;
      const raw = JSON.parse(fs.readFileSync(this.credentialsPath, 'utf8')) as StoredCredentialsMeta;
      return typeof raw.username === 'string' && raw.username.trim() ? raw.username.trim() : null;
    } catch {
      return null;
    }
  }

  async start(): Promise<void> {
    if (!this.cfg.enabled) {
      this.state = 'disabled';
      this.emitStatus();
      return;
    }

    this.state = 'starting';
    this.lastError = null;
    this.emitStatus();

    try {
      await this.loadBinding();
    } catch (err) {
      this.state = 'error';
      this.lastError = `無法載入 Spotify 原生音訊模組 (@sonn-audio/node-librespot)：${(err as Error).message}`;
      this.emitStatus();
      console.warn(`[Spotify] ${this.lastError}`);
      return;
    }

    if (fs.existsSync(this.credentialsPath)) {
      try {
        await this.connectWithStoredCredentials();
        return;
      } catch (err) {
        const msg = (err as Error).message;
        console.warn(`[Spotify] 已儲存憑證連線失敗：${msg}`);
        this.lastError = `Spotify 憑證連線失敗（${msg}），請重新完成 OAuth 授權或點擊重試。`;
      }
    }

    this.prepareAuthFlow();
  }

  private async connectWithStoredCredentials(): Promise<void> {
    const binding = await this.loadBinding();
    await this.closeSessionOnly();

    const session = await binding.createSessionWithCredentials(
      this.credentialsPath,
      'Discord Muse',
      null,
      null,
    );
    this.session = session;
    this.accountUsername = this.readStoredUsername() ?? this.accountUsername;
    this.pendingAuth = null;
    this.lastError = null;
    this.stopLocalCallbackServer();
    this.state = 'ready';
    console.log(
      `[Spotify] 原生音訊下載引擎已就緒（無搶占模式${this.accountUsername ? `，帳號：${this.accountUsername}` : ''}）`,
    );
    this.emitStatus();
  }

  private prepareAuthFlow(): void {
    const codeVerifier = toBase64Url(crypto.randomBytes(64));
    const codeChallenge = toBase64Url(crypto.createHash('sha256').update(codeVerifier).digest());
    const state = toBase64Url(crypto.randomBytes(24));

    const url = new URL('https://accounts.spotify.com/authorize');
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', this.clientId);
    url.searchParams.set('redirect_uri', this.redirectUri);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('state', state);
    url.searchParams.set('scope', SPOTIFY_OAUTH_SCOPES);

    this.pendingAuth = {
      state,
      codeVerifier,
      authUrl: url.toString(),
      createdAt: Date.now(),
    };
    this.state = 'awaiting_auth';
    this.emitStatus();

    if (this.enableLocalCallbackServer) {
      this.startLocalCallbackServer();
    }
  }

  private startLocalCallbackServer(): void {
    this.stopLocalCallbackServer();
    let parsedRedirect: URL;
    try {
      parsedRedirect = new URL(this.redirectUri);
    } catch {
      return;
    }
    if (parsedRedirect.hostname !== '127.0.0.1' && parsedRedirect.hostname !== 'localhost') {
      return;
    }
    const port = Number(parsedRedirect.port || 8898);
    const expectedPath = parsedRedirect.pathname || '/login';

    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${port}`);
      if (reqUrl.pathname !== expectedPath) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      void this.completeAuthCallback(reqUrl.toString())
        .then(() => {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(
            '<!doctype html><html><body style="font-family:sans-serif;padding:32px;background:#0f172a;color:#e2e8f0"><h2>✅ Spotify 授權完成</h2><p>Discord Muse 已成功連結你的 Spotify Premium 帳號（純下載不搶占模式），你可以關閉此視窗並返回控制台。</p></body></html>',
          );
        })
        .catch((err) => {
          res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
          res.end(
            `<!doctype html><html><body style="font-family:sans-serif;padding:32px;background:#0f172a;color:#fecaca"><h2>❌ Spotify 授權失敗</h2><p>${String((err as Error).message).replace(/</g, '&lt;')}</p></body></html>`,
          );
        });
    });

    server.on('error', () => {
      // Port may already be in use or unavailable in containerized headless environments; manual paste still works
      if (this.callbackServer === server) {
        this.callbackServer = null;
      }
    });
    server.listen(port, '127.0.0.1');
    server.unref?.();
    this.callbackServer = server;
  }

  private stopLocalCallbackServer(): void {
    if (!this.callbackServer) return;
    const srv = this.callbackServer;
    this.callbackServer = null;
    try {
      srv.close();
    } catch {
      // ignore
    }
  }

  async completeAuthCallback(callbackUrlOrCode: string): Promise<SpotifyDaemonStatus> {
    if (!this.cfg.enabled) {
      throw new Error('Spotify 原生音訊引擎未啟用。');
    }
    if (!this.pendingAuth) {
      this.prepareAuthFlow();
      throw new Error('授權工作階段已過期或尚未建立，請使用頁面上最新的授權連結重新登入。');
    }

    const { code, state } = parseOAuthCallbackInput(callbackUrlOrCode);
    if (state && state !== this.pendingAuth.state) {
      throw new Error('授權 state 驗證不符，請使用畫面上最新的 Spotify 授權連結重新登入。');
    }

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.redirectUri,
      client_id: this.clientId,
      code_verifier: this.pendingAuth.codeVerifier,
    });

    const tokenRes = await this.fetchImpl('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(15_000),
    });

    if (!tokenRes.ok) {
      const errText = await tokenRes.text().catch(() => '');
      throw new Error(
        `交換 Spotify OAuth 權杖失敗 (HTTP ${tokenRes.status})${errText ? `: ${errText.slice(0, 200)}` : ''}`,
      );
    }

    const tokenData = (await tokenRes.json()) as { access_token?: string };
    if (!tokenData.access_token) {
      throw new Error('Spotify 未回傳有效的 access_token。');
    }

    const binding = await this.loadBinding();
    const creds = await binding.loginWithAccessToken(tokenData.access_token, 'Discord Muse');
    const credentialsJson = creds.credentialsJson ?? creds.credentials_json;
    if (!credentialsJson) {
      throw new Error('無法取得可持久化的 Spotify 憑證資料。');
    }

    fs.mkdirSync(this.cfg.spotifyDir, { recursive: true });
    fs.writeFileSync(this.credentialsPath, credentialsJson, { encoding: 'utf8', mode: 0o600 });
    this.accountUsername = creds.username || this.readStoredUsername();

    await this.connectWithStoredCredentials();
    return this.getStatus();
  }

  private async closeSessionOnly(): Promise<void> {
    const prev = this.session;
    this.session = null;
    if (prev) {
      try {
        await prev.close();
      } catch {
        // ignore
      }
    }
  }

  async stop(): Promise<void> {
    this.stopLocalCallbackServer();
    await this.closeSessionOnly();
    if (this.cfg.enabled) {
      this.state = 'starting';
    }
    this.emitStatus();
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  async resetCredentials(): Promise<void> {
    this.stopLocalCallbackServer();
    await this.closeSessionOnly();
    for (const candidate of [this.credentialsPath, this.legacyStatePath]) {
      try {
        if (fs.existsSync(candidate)) {
          fs.rmSync(candidate, { force: true });
        }
      } catch {
        // ignore
      }
    }
    this.accountUsername = null;
    this.lastError = null;
    this.pendingAuth = null;
    if (this.cfg.enabled) {
      this.prepareAuthFlow();
    } else {
      this.state = 'disabled';
      this.emitStatus();
    }
  }

  /**
   * Serializes Spotify AudioKey lookups with minimum spacing & cooldown backoff so rapid
   * playlist pre-caching never triggers Spotify AudioKey code 2 rate limiting.
   */
  private enqueueSerialized<T>(task: () => Promise<T>): Promise<T> {
    const run = this.downloadChain.then(task, task);
    this.downloadChain = run.catch(() => undefined);
    return run;
  }

  private async waitForRateLimitSlot(): Promise<void> {
    const now = Date.now();
    const waitUntil = Math.max(this.lastRequestAt + this.minRequestSpacingMs, this.cooldownUntil);
    if (waitUntil > now) {
      await new Promise((r) => setTimeout(r, waitUntil - now));
    }
    this.lastRequestAt = Date.now();
  }

  getPreCacheCooldownRemainingMs(): number {
    return Math.max(0, this.precacheCooldownUntil - Date.now());
  }

  private async resolveAudioFileWithRetry(uri: string): Promise<ResolveAudioFileResult> {
    if (!this.isReady() || !this.session) {
      throw new Error(
        'Spotify 原生下載引擎尚未就緒，請先至網頁「全域設定」完成 Spotify Premium OAuth 授權。',
      );
    }

    const maxAttempts = this.retryBackoffMs.length + 1;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      await this.waitForRateLimitSlot();
      const activeSession = this.session;
      if (!activeSession) {
        throw new Error('Spotify 工作階段已中斷，請重新連線引擎。');
      }

      try {
        const result = await activeSession.resolveAudioFileAsync({
          uri,
          bitrate: this.cfg.bitrate,
        });
        this.consecutiveAudioKeyFailures = 0;
        this.precacheCooldownUntil = 0;
        return result;
      } catch (err) {
        const message = (err as Error)?.message || String(err);

        if (isRetryableAudioKeyError(err)) {
          if (attempt < this.retryBackoffMs.length) {
            const delayMs = this.retryBackoffMs[attempt];
            this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + delayMs);
            console.warn(
              `[Spotify] 取得音訊金鑰暫時受限 (${uri})，將在 ${delayMs}ms 後重試 (${attempt + 1}/${this.retryBackoffMs.length})：${message}`,
            );
            await new Promise((r) => setTimeout(r, delayMs));
            continue;
          }

          this.consecutiveAudioKeyFailures++;
          if (this.consecutiveAudioKeyFailures >= 2) {
            this.precacheCooldownUntil = Math.max(
              this.precacheCooldownUntil,
              Date.now() + this.audioKeyCircuitCooldownMs,
            );
            console.warn(
              `[Spotify] 連續 ${this.consecutiveAudioKeyFailures} 首取得 AesKey 受限，背景預先緩存將冷卻 ${Math.round(this.audioKeyCircuitCooldownMs / 1000)} 秒以避開限流。`,
            );
          }
        }

        throw new Error(`無法取得 Spotify 音訊串流：${message}`);
      }
    }

    throw new Error('無法取得 Spotify 音訊金鑰，請稍後再試。');
  }

  /**
   * Implements `AudioDownloader` for `CacheManager`'s `spotify` bucket.
   * Downloads and decrypts the original Spotify audio file directly to `data/spotify-cache/`
   * without activating any Spotify Connect playback device.
   */
  async downloadAudio(
    url: string,
    cacheDir: string,
    trackKey: string,
    onProgress?: (percent: number) => void,
  ): Promise<{ filePath: string; fileSizeBytes: number }> {
    const uri = toSpotifyUri(url);
    if (!uri) {
      throw new Error(`無法辨識 Spotify 曲目 URI：${url}`);
    }

    const resolved = await this.enqueueSerialized(() => this.resolveAudioFileWithRetry(uri));
    onProgress?.(5);

    return decryptSpotifyAudioToFile({
      cdnUrl: resolved.cdnUrl,
      keyHex: resolved.keyHex,
      format: resolved.format,
      cacheDir,
      trackKey,
      onProgress,
      fetchImpl: this.fetchImpl,
    });
  }

  // ==================== Authenticated Spotify Catalog Lookup ====================

  private async fetchSpotifyWebApiJson<T>(endpoint: string, timeoutMs = 12_000): Promise<T> {
    if (!this.isReady() || !this.session) {
      throw new Error('Spotify 原生下載引擎尚未登入就緒。');
    }
    const tokens: SessionTokens = await this.session.getTokens();
    const url = endpoint.startsWith('http')
      ? endpoint
      : `https://api.spotify.com/v1${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`;

    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `${tokens.tokenType || 'Bearer'} ${tokens.accessToken}`,
    };
    if (tokens.clientToken) {
      headers['client-token'] = tokens.clientToken;
    }

    const res = await this.fetchImpl(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Spotify API 錯誤 (HTTP ${res.status})${text ? `: ${text.slice(0, 160)}` : ''}`);
    }
    return (await res.json()) as T;
  }

  private mapWebApiTrackObject(
    raw: Record<string, unknown> | null | undefined,
    fallbackCover?: string | null,
  ): SpotifyContextTrack | null {
    if (!raw || typeof raw !== 'object') return null;
    const uri = typeof raw.uri === 'string' ? raw.uri : '';
    if (!/^spotify:(?:track|episode):[A-Za-z0-9]{22}$/i.test(uri)) return null;

    const artists = Array.isArray(raw.artists)
      ? raw.artists
          .map((a) => (typeof a === 'string' ? a : (a as { name?: string })?.name))
          .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
      : [];

    const album = raw.album as { name?: string; images?: Array<{ url?: string }> } | undefined;
    const directImages = raw.images as Array<{ url?: string }> | undefined;
    const cover =
      album?.images?.find((img) => typeof img?.url === 'string' && img.url)?.url ??
      directImages?.find((img) => typeof img?.url === 'string' && img.url)?.url ??
      fallbackCover ??
      undefined;

    return {
      uri,
      name: typeof raw.name === 'string' ? raw.name : undefined,
      artist_names: artists.length > 0 ? artists : undefined,
      album_name: typeof album?.name === 'string' ? album.name : undefined,
      album_cover_url: cover,
      duration_ms: Number(raw.duration_ms ?? 0),
    };
  }

  async searchTracks(query: string, limit = 10, timeoutMs = 12_000): Promise<SpotifyContextTrack[]> {
    const safeLimit = Math.max(1, Math.min(20, Math.floor(limit)));
    const data = await this.fetchSpotifyWebApiJson<{
      tracks?: { items?: Array<Record<string, unknown>> };
    }>(
      `/search?q=${encodeURIComponent(query.trim())}&type=track&limit=${safeLimit}`,
      timeoutMs,
    );
    const items = Array.isArray(data?.tracks?.items) ? data.tracks.items : [];
    return items
      .map((item) => this.mapWebApiTrackObject(item))
      .filter((t): t is SpotifyContextTrack => t !== null)
      .slice(0, safeLimit);
  }

  async getContextTracks(uri: string, timeoutMs = 15_000): Promise<SpotifyContextTrack[]> {
    const match = uri.trim().match(/^spotify:(playlist|album|artist|show):([A-Za-z0-9]{22})$/i);
    if (!match) return [];
    const type = match[1].toLowerCase();
    const id = match[2];
    const results: SpotifyContextTrack[] = [];
    const maxTotal = 200;

    if (type === 'playlist') {
      let nextUrl: string | null =
        `/playlists/${id}/tracks?limit=100&fields=items(track(uri,name,duration_ms,artists(name),album(name,images))),next`;
      while (nextUrl && results.length < maxTotal) {
        const page: {
          items?: Array<{ track?: Record<string, unknown> | null }>;
          next?: string | null;
        } = await this.fetchSpotifyWebApiJson(nextUrl, timeoutMs);
        for (const item of page.items ?? []) {
          const mapped = this.mapWebApiTrackObject(item.track);
          if (mapped) results.push(mapped);
          if (results.length >= maxTotal) break;
        }
        nextUrl = page.next ?? null;
      }
      return results;
    }

    if (type === 'album') {
      const album = await this.fetchSpotifyWebApiJson<{
        images?: Array<{ url?: string }>;
        tracks?: { items?: Array<Record<string, unknown>>; next?: string | null };
      }>(`/albums/${id}`, timeoutMs);
      const albumCover = album.images?.[0]?.url ?? null;
      for (const item of album.tracks?.items ?? []) {
        const mapped = this.mapWebApiTrackObject(item, albumCover);
        if (mapped) results.push(mapped);
        if (results.length >= maxTotal) break;
      }
      let nextUrl = album.tracks?.next ?? null;
      while (nextUrl && results.length < maxTotal) {
        const page: { items?: Array<Record<string, unknown>>; next?: string | null } =
          await this.fetchSpotifyWebApiJson(nextUrl, timeoutMs);
        for (const item of page.items ?? []) {
          const mapped = this.mapWebApiTrackObject(item, albumCover);
          if (mapped) results.push(mapped);
          if (results.length >= maxTotal) break;
        }
        nextUrl = page.next ?? null;
      }
      return results;
    }

    if (type === 'artist') {
      const data = await this.fetchSpotifyWebApiJson<{
        tracks?: Array<Record<string, unknown>>;
      }>(`/artists/${id}/top-tracks`, timeoutMs);
      for (const item of data.tracks ?? []) {
        const mapped = this.mapWebApiTrackObject(item);
        if (mapped) results.push(mapped);
      }
      return results;
    }

    if (type === 'show') {
      let nextUrl: string | null = `/shows/${id}/episodes?limit=50`;
      while (nextUrl && results.length < maxTotal) {
        const page: { items?: Array<Record<string, unknown>>; next?: string | null } =
          await this.fetchSpotifyWebApiJson(nextUrl, timeoutMs);
        for (const item of page.items ?? []) {
          const mapped = this.mapWebApiTrackObject(item);
          if (mapped) results.push(mapped);
          if (results.length >= maxTotal) break;
        }
        nextUrl = page.next ?? null;
      }
      return results;
    }

    return results;
  }

  private emitStatus(): void {
    this.emit('statusChange', this.getStatus());
  }
}
