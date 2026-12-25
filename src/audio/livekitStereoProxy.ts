import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import {
  LiveKitRtcConnection,
  buildLiveKitUrlForRtcSdk,
  defaultVoiceScheme,
  resolveLiveKitToken,
} from '@fluxerjs/voice';
import WebSocket, { WebSocketServer, type RawData } from 'ws';

// LiveKit Protocol field numbers (protobufs/livekit_rtc.proto & livekit_models.proto)
const SIGNAL_REQUEST_ADD_TRACK_FIELD = 4;
const ADD_TRACK_TYPE_FIELD = 3;
const ADD_TRACK_DISABLE_DTX_FIELD = 7;
const ADD_TRACK_STEREO_FIELD = 12;
const ADD_TRACK_AUDIO_FEATURES_FIELD = 17;

const TRACK_TYPE_AUDIO = 0;
const AUDIO_FEATURE_TF_STEREO = 0;
const AUDIO_FEATURE_TF_NO_DTX = 1;

interface ProtoRawField {
  fieldNumber: number;
  wireType: number;
  raw: Buffer;
  payloadStart: number;
  payloadEnd: number;
  varintValue?: bigint;
}

function readVarint(buf: Buffer, offset: number): { value: bigint; nextOffset: number } | null {
  let result = 0n;
  let shift = 0n;
  let pos = offset;

  while (pos < buf.length && shift < 70n) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: pos };
    }
    shift += 7n;
  }

  return null;
}

function encodeVarint(value: number): Buffer {
  let v = value >>> 0;
  const bytes: number[] = [];
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function parseRawFields(buf: Buffer): ProtoRawField[] | null {
  const fields: ProtoRawField[] = [];
  let offset = 0;

  while (offset < buf.length) {
    const fieldStart = offset;
    const tagRes = readVarint(buf, offset);
    if (!tagRes) return null;

    const tag = Number(tagRes.value);
    if (!Number.isSafeInteger(tag) || tag <= 0) return null;
    const fieldNumber = tag >>> 3;
    const wireType = tag & 0x07;
    if (fieldNumber <= 0) return null;

    offset = tagRes.nextOffset;
    let payloadStart = offset;
    let payloadEnd = offset;
    let varintValue: bigint | undefined;

    switch (wireType) {
      case 0: {
        const valRes = readVarint(buf, offset);
        if (!valRes) return null;
        varintValue = valRes.value;
        payloadStart = offset;
        payloadEnd = valRes.nextOffset;
        offset = valRes.nextOffset;
        break;
      }
      case 1: {
        if (offset + 8 > buf.length) return null;
        payloadStart = offset;
        payloadEnd = offset + 8;
        offset += 8;
        break;
      }
      case 2: {
        const lenRes = readVarint(buf, offset);
        if (!lenRes) return null;
        const len = Number(lenRes.value);
        if (!Number.isSafeInteger(len) || len < 0 || lenRes.nextOffset + len > buf.length) {
          return null;
        }
        payloadStart = lenRes.nextOffset;
        payloadEnd = lenRes.nextOffset + len;
        offset = payloadEnd;
        break;
      }
      case 5: {
        if (offset + 4 > buf.length) return null;
        payloadStart = offset;
        payloadEnd = offset + 4;
        offset += 4;
        break;
      }
      default:
        // Unsupported/deprecated wire type (groups or invalid) -> bail out safely
        return null;
    }

    fields.push({
      fieldNumber,
      wireType,
      raw: buf.subarray(fieldStart, offset),
      payloadStart,
      payloadEnd,
      varintValue,
    });
  }

  return fields;
}

function patchAddTrackRequest(addTrackBuf: Buffer): { buffer: Buffer; patched: boolean } {
  const fields = parseRawFields(addTrackBuf);
  if (!fields) {
    return { buffer: addTrackBuf, patched: false };
  }

  let trackType = TRACK_TYPE_AUDIO;
  let disableDtx = false;
  let hasStereoTrue = false;
  const features: number[] = [];

  for (const field of fields) {
    if (field.fieldNumber === ADD_TRACK_TYPE_FIELD && field.wireType === 0) {
      trackType = Number(field.varintValue ?? 0n);
    } else if (field.fieldNumber === ADD_TRACK_DISABLE_DTX_FIELD && field.wireType === 0) {
      disableDtx = (field.varintValue ?? 0n) !== 0n;
    } else if (field.fieldNumber === ADD_TRACK_STEREO_FIELD && field.wireType === 0) {
      hasStereoTrue = (field.varintValue ?? 0n) !== 0n;
    } else if (field.fieldNumber === ADD_TRACK_AUDIO_FEATURES_FIELD) {
      if (field.wireType === 0) {
        const feat = Number(field.varintValue ?? 0n);
        if (!features.includes(feat)) features.push(feat);
      } else if (field.wireType === 2) {
        let pos = field.payloadStart;
        while (pos < field.payloadEnd) {
          const item = readVarint(addTrackBuf, pos);
          if (!item) return { buffer: addTrackBuf, patched: false };
          const feat = Number(item.value);
          if (!features.includes(feat)) features.push(feat);
          pos = item.nextOffset;
        }
      }
    }
  }

  // Only patch audio tracks; leave video & data tracks untouched
  if (trackType !== TRACK_TYPE_AUDIO) {
    return { buffer: addTrackBuf, patched: false };
  }

  const hasStereoFeature = features.includes(AUDIO_FEATURE_TF_STEREO);
  const hasNoDtxFeature = features.includes(AUDIO_FEATURE_TF_NO_DTX);

  if (hasStereoTrue && hasStereoFeature && (!disableDtx || hasNoDtxFeature)) {
    return { buffer: addTrackBuf, patched: false };
  }

  if (!hasStereoFeature) {
    features.push(AUDIO_FEATURE_TF_STEREO);
  }
  if (disableDtx && !hasNoDtxFeature) {
    features.push(AUDIO_FEATURE_TF_NO_DTX);
  }

  const parts: Buffer[] = [];
  for (const field of fields) {
    if (
      field.fieldNumber === ADD_TRACK_STEREO_FIELD ||
      field.fieldNumber === ADD_TRACK_AUDIO_FEATURES_FIELD
    ) {
      continue;
    }
    parts.push(field.raw);
  }

  // field 12 (stereo): tag = (12 << 3) | 0 = 0x60, value = 1
  parts.push(encodeVarint((ADD_TRACK_STEREO_FIELD << 3) | 0), Buffer.from([1]));

  // field 17 (audio_features, packed): tag = (17 << 3) | 2 = 138
  const packedPayload = Buffer.concat(features.map((f) => encodeVarint(f)));
  parts.push(
    encodeVarint((ADD_TRACK_AUDIO_FEATURES_FIELD << 3) | 2),
    encodeVarint(packedPayload.length),
    packedPayload,
  );

  return { buffer: Buffer.concat(parts), patched: true };
}

/**
 * Patches a serialized `livekit.SignalRequest` protobuf frame so that any
 * `AddTrackRequest` for an audio track explicitly advertises `stereo = true`
 * and `AudioTrackFeature.TF_STEREO` (plus `TF_NO_DTX` when `disable_dtx` is set).
 *
 * Works around livekit/rust-sdks#1018 (#1023/#1330/#1337) where `@livekit/rtc-node`
 * never sets `TF_STEREO`, causing LiveKit SFU to strip `stereo=1` and force
 * libwebrtc Opus into mono VoIP mode.
 */
export function patchSignalRequestForStereoAudio(
  payload: Buffer,
): { buffer: Buffer; patched: boolean } {
  if (payload.length === 0) {
    return { buffer: payload, patched: false };
  }

  try {
    const outerFields = parseRawFields(payload);
    if (!outerFields) {
      return { buffer: payload, patched: false };
    }

    let anyPatched = false;
    const outParts: Buffer[] = [];

    for (const field of outerFields) {
      if (field.fieldNumber === SIGNAL_REQUEST_ADD_TRACK_FIELD && field.wireType === 2) {
        const innerSlice = payload.subarray(field.payloadStart, field.payloadEnd);
        const result = patchAddTrackRequest(innerSlice);
        if (result.patched) {
          anyPatched = true;
          outParts.push(
            encodeVarint((SIGNAL_REQUEST_ADD_TRACK_FIELD << 3) | 2),
            encodeVarint(result.buffer.length),
            result.buffer,
          );
          continue;
        }
      }
      outParts.push(field.raw);
    }

    if (!anyPatched) {
      return { buffer: payload, patched: false };
    }

    return { buffer: Buffer.concat(outParts), patched: true };
  } catch {
    return { buffer: payload, patched: false };
  }
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function safeCloseWebSocket(ws: WebSocket, code?: number, reason?: Buffer): void {
  if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) return;
  try {
    const validCode =
      typeof code === 'number' &&
      code >= 1000 &&
      code <= 4999 &&
      code !== 1004 &&
      code !== 1005 &&
      code !== 1006 &&
      code !== 1015;
    if (validCode) {
      ws.close(code, reason);
    } else {
      ws.close();
    }
  } catch {
    try {
      ws.terminate();
    } catch {
      // ignore
    }
  }
}

export interface LiveKitSignalingProxyOptions {
  onPatchedAudioTrack?: () => void;
}

/**
 * Loopback-only (`127.0.0.1:0`) HTTP + WebSocket signaling proxy for a single
 * LiveKit room connection. Only signaling control frames pass through here;
 * WebRTC UDP/SRTP media still flows directly between `@livekit/rtc-node` and
 * the remote LiveKit SFU with zero added media latency.
 */
export class LiveKitSignalingProxy {
  private readonly upstreamWsOrigin: string;
  private readonly upstreamHttpOrigin: string;
  private readonly isSecureUpstream: boolean;
  private readonly basePath: string;
  private readonly onPatchedAudioTrack?: () => void;

  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private readonly activeSockets = new Set<WebSocket>();
  private closed = false;
  public localUrl = '';

  constructor(upstreamWsBaseUrl: string, options: LiveKitSignalingProxyOptions = {}) {
    const parsed = new URL(upstreamWsBaseUrl);
    this.isSecureUpstream = parsed.protocol === 'wss:' || parsed.protocol === 'https:';
    const wsProto = this.isSecureUpstream ? 'wss:' : 'ws:';
    const httpProto = this.isSecureUpstream ? 'https:' : 'http:';
    this.upstreamWsOrigin = `${wsProto}//${parsed.host}`;
    this.upstreamHttpOrigin = `${httpProto}//${parsed.host}`;
    this.basePath = parsed.pathname.replace(/\/+$/, '');
    this.onPatchedAudioTrack = options.onPatchedAudioTrack;
  }

  async start(): Promise<string> {
    if (this.closed) {
      throw new Error('LiveKitSignalingProxy is already closed');
    }

    const wss = new WebSocketServer({ noServer: true });
    const server = http.createServer((req, res) => {
      this.handleHttpProxy(req, res);
    });

    server.on('upgrade', (req, socket, head) => {
      if (this.closed) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (clientWs) => {
        this.handleWebSocketBridge(clientWs, req);
      });
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(0, '127.0.0.1');
    });

    server.unref?.();
    const addr = server.address() as AddressInfo | null;
    if (!addr || typeof addr.port !== 'number') {
      server.close();
      throw new Error('Unable to determine LiveKitSignalingProxy listen port');
    }

    this.server = server;
    this.wss = wss;
    this.localUrl = `ws://127.0.0.1:${addr.port}${this.basePath}`;
    return this.localUrl;
  }

  private handleHttpProxy(req: IncomingMessage, res: ServerResponse): void {
    const targetUrl = new URL(req.url || '/', this.upstreamHttpOrigin);
    const headers: Record<string, string | string[]> = {};
    for (const key of ['authorization', 'user-agent', 'accept', 'content-type']) {
      const val = req.headers[key];
      if (val !== undefined) headers[key] = val;
    }

    const requester = this.isSecureUpstream ? https.request : http.request;
    const upstreamReq = requester(
      targetUrl,
      {
        method: req.method || 'GET',
        headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502);
      }
      res.end();
    });

    req.pipe(upstreamReq);
  }

  private handleWebSocketBridge(clientWs: WebSocket, req: IncomingMessage): void {
    const targetUrl = `${this.upstreamWsOrigin}${req.url || '/rtc'}`;
    const headers: Record<string, string> = {};
    if (typeof req.headers.authorization === 'string') {
      headers.authorization = req.headers.authorization;
    }
    if (typeof req.headers['user-agent'] === 'string') {
      headers['user-agent'] = req.headers['user-agent'];
    }

    const protocolsHeader = req.headers['sec-websocket-protocol'];
    const protocols =
      typeof protocolsHeader === 'string' && protocolsHeader.trim().length > 0
        ? protocolsHeader
            .split(',')
            .map((p) => p.trim())
            .filter(Boolean)
        : undefined;

    const upstreamWs = protocols
      ? new WebSocket(targetUrl, protocols, { headers })
      : new WebSocket(targetUrl, { headers });

    this.activeSockets.add(clientWs);
    this.activeSockets.add(upstreamWs);

    const pendingClientFrames: Array<{ data: Buffer | string; isBinary: boolean }> = [];

    const forwardClientFrame = (data: Buffer | string, isBinary: boolean) => {
      if (upstreamWs.readyState !== WebSocket.OPEN) return;
      if (isBinary && Buffer.isBuffer(data)) {
        const { buffer, patched } = patchSignalRequestForStereoAudio(data);
        if (patched) {
          this.onPatchedAudioTrack?.();
        }
        upstreamWs.send(buffer, { binary: true });
      } else {
        upstreamWs.send(data, { binary: isBinary });
      }
    };

    clientWs.on('message', (raw, isBinary) => {
      const payload = isBinary ? rawDataToBuffer(raw) : rawDataToBuffer(raw).toString('utf8');
      if (upstreamWs.readyState === WebSocket.OPEN) {
        forwardClientFrame(payload, isBinary);
      } else if (upstreamWs.readyState === WebSocket.CONNECTING) {
        pendingClientFrames.push({ data: payload, isBinary });
      }
    });

    upstreamWs.on('open', () => {
      for (const frame of pendingClientFrames) {
        forwardClientFrame(frame.data, frame.isBinary);
      }
      pendingClientFrames.length = 0;
    });

    upstreamWs.on('message', (raw, isBinary) => {
      if (clientWs.readyState !== WebSocket.OPEN) return;
      clientWs.send(raw, { binary: isBinary });
    });

    clientWs.on('close', (code, reason) => {
      this.activeSockets.delete(clientWs);
      safeCloseWebSocket(upstreamWs, code, reason);
    });

    upstreamWs.on('close', (code, reason) => {
      this.activeSockets.delete(upstreamWs);
      safeCloseWebSocket(clientWs, code, reason);
    });

    clientWs.on('error', () => {
      safeCloseWebSocket(upstreamWs);
    });

    upstreamWs.on('error', () => {
      safeCloseWebSocket(clientWs);
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    for (const sock of this.activeSockets) {
      safeCloseWebSocket(sock);
    }
    this.activeSockets.clear();

    const wss = this.wss;
    const server = this.server;
    this.wss = null;
    this.server = null;

    if (wss) {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}

interface LiveKitRtcConnectionInternal {
  client?: { instance?: { endpoints?: { api_public?: string } } };
  lastServerEndpoint?: string | null;
  lastServerToken?: string | null;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
  connect(
    server: { endpoint?: string | null; token?: string | null },
    state: unknown,
  ): Promise<void>;
}

let proxyInstalled = false;
const activeProxies = new WeakMap<object, LiveKitSignalingProxy>();

/**
 * Installs an idempotent hook on `LiveKitRtcConnection.prototype.connect` so every
 * Fluxer LiveKit connection routes its signaling WebSocket through a local loopback
 * `LiveKitSignalingProxy` that injects `stereo=true` and `TF_STEREO` into audio
 * `AddTrackRequest` frames.
 *
 * Fail-safe: if proxy startup fails for any reason, it seamlessly falls back to
 * connecting directly to the remote LiveKit server.
 */
export function installLiveKitStereoSignalingProxy(): void {
  if (proxyInstalled) return;
  proxyInstalled = true;

  const proto = LiveKitRtcConnection.prototype as unknown as LiveKitRtcConnectionInternal;
  const originalConnect = proto.connect;

  proto.connect = async function patchedConnect(
    this: LiveKitRtcConnectionInternal,
    server: { endpoint?: string | null; token?: string | null },
    state: unknown,
  ): Promise<void> {
    const rawEndpoint = (server?.endpoint ?? '').trim();
    const resolvedToken = resolveLiveKitToken(rawEndpoint, server?.token ?? null);

    if (!rawEndpoint || !resolvedToken) {
      return originalConnect.call(this, server, state);
    }

    const prevProxy = activeProxies.get(this);
    if (prevProxy) {
      activeProxies.delete(this);
      await prevProxy.close().catch(() => undefined);
    }

    let upstreamUrl: string;
    try {
      upstreamUrl = buildLiveKitUrlForRtcSdk(rawEndpoint, {
        defaultScheme: defaultVoiceScheme(this.client?.instance?.endpoints?.api_public),
      });
    } catch {
      return originalConnect.call(this, server, state);
    }

    let proxy: LiveKitSignalingProxy;
    let localUrl: string;
    try {
      proxy = new LiveKitSignalingProxy(upstreamUrl, {
        onPatchedAudioTrack: () => {
          console.log('[FluxerStereoProxy] 已在 LiveKit AddTrackRequest 注入 TF_STEREO / stereo=true');
        },
      });
      localUrl = await proxy.start();
    } catch (err) {
      console.warn(
        `[FluxerStereoProxy] 無法啟動本機信令代理 (${(err as Error).message})，改以直連模式連線。`,
      );
      return originalConnect.call(this, server, state);
    }

    activeProxies.set(this, proxy);
    const cleanupProxy = () => {
      if (activeProxies.get(this) === proxy) {
        activeProxies.delete(this);
      }
      void proxy.close().catch(() => undefined);
    };
    this.once('disconnect', cleanupProxy);

    try {
      await originalConnect.call(
        this,
        {
          ...server,
          endpoint: localUrl,
          token: resolvedToken,
        },
        state,
      );
      // Restore real server endpoint/token so LiveKitRtcConnection.isSameServer() stays accurate
      this.lastServerEndpoint = rawEndpoint;
      this.lastServerToken = resolvedToken;
    } catch (err) {
      this.off('disconnect', cleanupProxy);
      cleanupProxy();
      throw err;
    }
  };
}
