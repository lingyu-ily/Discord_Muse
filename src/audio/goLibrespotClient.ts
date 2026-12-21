import { EventEmitter } from 'node:events';

export interface GoLibrespotTrackInfo {
  uri: string;
  name: string;
  artist_names?: string[];
  album_name?: string;
  album_cover_url?: string;
  position?: number;
  duration?: number;
}

export interface GoLibrespotStatus {
  username?: string;
  device_id?: string;
  device_name?: string;
  device_type?: string;
  volume?: number;
  volume_steps?: number;
  repeat_context?: boolean;
  repeat_track?: boolean;
  shuffle_context?: boolean;
  stopped?: boolean;
  paused?: boolean;
  buffering?: boolean;
  track?: GoLibrespotTrackInfo | null;
}

export interface GoLibrespotContextTrack {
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

export interface GoLibrespotEvent {
  type:
    | 'active'
    | 'inactive'
    | 'metadata'
    | 'will_play'
    | 'playing'
    | 'paused'
    | 'not_playing'
    | 'stopped'
    | 'seek'
    | 'volume'
    | 'playback_error'
    | 'cluster'
    | string;
  data?: Record<string, unknown>;
}

export interface GoLibrespotClientOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (url: string) => WebSocket;
  reconnectDelayMs?: number;
}

export class GoLibrespotClient extends EventEmitter {
  private readonly baseUrl: string;
  private readonly wsUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketFactory: (url: string) => WebSocket;
  private readonly reconnectDelayMs: number;

  private ws: WebSocket | null = null;
  private wsStarted = false;
  private wsConnected = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: GoLibrespotClientOptions) {
    super();
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.wsUrl = this.baseUrl.replace(/^http/i, 'ws') + '/events';
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.webSocketFactory = options.webSocketFactory ?? ((url) => new WebSocket(url));
    this.reconnectDelayMs = options.reconnectDelayMs ?? 1500;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  isEventStreamConnected(): boolean {
    return this.wsConnected;
  }

  private async requestJson<T>(
    endpoint: string,
    init: RequestInit = {},
    timeoutMs = 12_000,
  ): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${endpoint}`, {
      ...init,
      headers: {
        Accept: 'application/json',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(
        `go-librespot API ${endpoint} 失敗 (HTTP ${res.status})${text ? `: ${text.slice(0, 200)}` : ''}`,
      );
    }

    const contentType = res.headers.get('content-type') ?? '';
    if (res.status === 204 || !contentType.includes('application/json')) {
      const raw = await res.text().catch(() => '');
      if (!raw.trim()) return undefined as T;
      try {
        return JSON.parse(raw) as T;
      } catch {
        return undefined as T;
      }
    }

    return (await res.json()) as T;
  }

  async getStatus(timeoutMs = 5_000): Promise<GoLibrespotStatus> {
    return this.requestJson<GoLibrespotStatus>('/status', { method: 'GET' }, timeoutMs);
  }

  async play(params: {
    uri: string;
    skipToUri?: string;
    paused?: boolean;
  }): Promise<void> {
    const body: Record<string, unknown> = {
      uri: params.uri,
      paused: params.paused ?? false,
    };
    if (params.skipToUri) {
      body.skip_to_uri = params.skipToUri;
    }
    await this.requestJson(
      '/player/play',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
      25_000,
    );
  }

  async pause(): Promise<void> {
    await this.requestJson('/player/pause', { method: 'POST' });
  }

  async resume(): Promise<void> {
    await this.requestJson('/player/resume', { method: 'POST' });
  }

  async next(): Promise<void> {
    await this.requestJson('/player/next', { method: 'POST' });
  }

  async prev(): Promise<void> {
    await this.requestJson('/player/prev', { method: 'POST' });
  }

  async seek(positionMs: number, relative = false): Promise<void> {
    await this.requestJson('/player/seek', {
      method: 'POST',
      body: JSON.stringify({
        position: Math.max(0, Math.floor(positionMs)),
        relative,
      }),
    });
  }

  async getContextTracks(uri: string, timeoutMs = 15_000): Promise<GoLibrespotContextTrack[]> {
    const data = await this.requestJson<
      GoLibrespotContextTrack[] | { tracks?: GoLibrespotContextTrack[]; items?: GoLibrespotContextTrack[] }
    >(`/context/tracks?uri=${encodeURIComponent(uri)}`, { method: 'GET' }, timeoutMs);

    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.tracks)) return data.tracks;
    if (Array.isArray(data?.items)) return data.items;
    return [];
  }

  async searchTracks(query: string, limit = 10, timeoutMs = 12_000): Promise<GoLibrespotContextTrack[]> {
    const safeLimit = Math.max(1, Math.min(20, Math.floor(limit)));
    const data = await this.requestJson<
      | GoLibrespotContextTrack[]
      | {
          tracks?: GoLibrespotContextTrack[] | { items?: GoLibrespotContextTrack[] };
          items?: GoLibrespotContextTrack[];
          results?: GoLibrespotContextTrack[];
        }
    >(
      `/search/tracks?q=${encodeURIComponent(query.trim())}&limit=${safeLimit}`,
      { method: 'GET' },
      timeoutMs,
    );

    if (Array.isArray(data)) return data.slice(0, safeLimit);
    if (Array.isArray(data?.items)) return data.items.slice(0, safeLimit);
    if (Array.isArray(data?.results)) return data.results.slice(0, safeLimit);
    if (Array.isArray(data?.tracks)) return data.tracks.slice(0, safeLimit);
    if (data?.tracks && !Array.isArray(data.tracks) && Array.isArray(data.tracks.items)) {
      return data.tracks.items.slice(0, safeLimit);
    }
    return [];
  }

  startEvents(): void {
    if (this.wsStarted) return;
    this.wsStarted = true;
    this.connectWebSocket();
  }

  stopEvents(): void {
    this.wsStarted = false;
    this.wsConnected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  private connectWebSocket(): void {
    if (!this.wsStarted) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    let ws: WebSocket;
    try {
      ws = this.webSocketFactory(this.wsUrl);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.wsConnected = true;
      this.emit('wsOpen');
    });

    ws.addEventListener('message', (evt) => {
      if (this.ws !== ws) return;
      try {
        const raw = typeof evt.data === 'string' ? evt.data : String(evt.data ?? '');
        const parsed = JSON.parse(raw) as GoLibrespotEvent;
        if (parsed && typeof parsed.type === 'string') {
          this.emit('event', parsed);
        }
      } catch {
        // ignore malformed event payload
      }
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      const wasConnected = this.wsConnected;
      this.wsConnected = false;
      this.ws = null;
      if (wasConnected) {
        this.emit('wsClose');
      }
      this.scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      if (this.ws !== ws) return;
      try {
        ws.close();
      } catch {
        // ignore
      }
    });
  }

  private scheduleReconnect(): void {
    if (!this.wsStarted || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectWebSocket();
    }, this.reconnectDelayMs);
    this.reconnectTimer.unref?.();
  }
}
