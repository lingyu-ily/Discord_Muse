import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  LiveKitRtcConnection,
  type VoiceConnection,
  type VoiceManager,
} from '@fluxerjs/voice';
import {
  AudioFrame,
  AudioSource,
  LocalAudioTrack,
  TrackPublishOptions,
  TrackSource,
  type Room,
} from '@livekit/rtc-node';
import prism from 'prism-media';
import type { BinaryManager } from './binaryManager.js';
import {
  PCM_CHANNELS,
  PCM_FRAME_BYTES,
  PCM_FRAME_MS,
  PCM_SAMPLE_RATE,
  PCM_SAMPLES_PER_FRAME,
  type PcmMixerStream,
} from './pcmMixer.js';
import type { VoiceTransport } from './voiceTransport.js';

export const DEFAULT_FLUXER_AUDIO_BITRATE_KBPS = 256;
export const MIN_FLUXER_AUDIO_BITRATE_KBPS = 48;
export const MAX_FLUXER_AUDIO_BITRATE_KBPS = 510;

const OPUS_SET_BITRATE_REQUEST = 4002;

function clampFluxerBitrateKbps(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_FLUXER_AUDIO_BITRATE_KBPS;
  }
  return Math.max(
    MIN_FLUXER_AUDIO_BITRATE_KBPS,
    Math.min(MAX_FLUXER_AUDIO_BITRATE_KBPS, Math.round(value)),
  );
}

export type FluxerVoiceConnectionLike = VoiceConnection | LiveKitRtcConnection;

export interface FluxerVoiceTransportOptions {
  guildId: string;
  channelId: string;
  channelName: string;
  voiceManager: Pick<VoiceManager, 'join' | 'leaveChannel' | 'on' | 'off'>;
  channel: Parameters<VoiceManager['join']>[0];
  isStageChannel?: boolean;
  binaries?: BinaryManager;
  audioBitrateKbps?: number;
}

interface LiveKitRoomHandle {
  isConnected?: boolean;
  localParticipant?: {
    publishTrack(track: LocalAudioTrack, options?: TrackPublishOptions): Promise<unknown>;
    unpublishTrack?(trackSid: string, stopOnUnpublish?: boolean): Promise<unknown>;
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function bufferToInt16Stereo(chunk: Buffer): Int16Array {
  const totalSamples = PCM_SAMPLES_PER_FRAME * PCM_CHANNELS;
  const out = new Int16Array(totalSamples);
  const availableSamples = Math.min(totalSamples, Math.floor(chunk.byteLength / 2));
  if (chunk.byteOffset % 2 === 0 && availableSamples === totalSamples) {
    out.set(new Int16Array(chunk.buffer, chunk.byteOffset, totalSamples));
    return out;
  }
  for (let i = 0; i < availableSamples; i++) {
    out[i] = chunk.readInt16LE(i * 2);
  }
  return out;
}

function extractLiveKitRoom(connection: FluxerVoiceConnectionLike): LiveKitRoomHandle | null {
  const candidate = (connection as unknown as { room?: Room | LiveKitRoomHandle | null }).room;
  if (candidate && candidate.localParticipant) {
    return candidate;
  }
  return null;
}

function isLiveKitConnection(
  connection: FluxerVoiceConnectionLike,
): connection is LiveKitRtcConnection {
  return (
    connection instanceof LiveKitRtcConnection ||
    typeof (connection as { isConnected?: unknown }).isConnected === 'function'
  );
}

/**
 * VoiceTransport implementation for Fluxer (@fluxerjs/voice).
 *
 * Audio output strategies (in priority order):
 * 1. LiveKit direct 48kHz Stereo Int16 PCM via @livekit/rtc-node AudioSource (zero re-encoding, true stereo, accurate 20ms pacing)
 * 2. LiveKit WebM/Opus fallback via FFmpeg -> connection.play() if LiveKit Room handle is unavailable
 * 3. Legacy UDP VoiceConnection via prism.opus.Encoder -> connection.playOpus()
 */
export class FluxerVoiceTransport extends EventEmitter implements VoiceTransport {
  public readonly channelId: string;
  public readonly channelName: string;

  private readonly guildId: string;
  private readonly voiceManager: FluxerVoiceTransportOptions['voiceManager'];
  private readonly channel: FluxerVoiceTransportOptions['channel'];
  private readonly isStageChannel: boolean;
  private readonly binaries?: BinaryManager;
  private readonly audioBitrateKbps: number;

  private connection: FluxerVoiceConnectionLike | null = null;
  private activeMixer: PcmMixerStream | null = null;
  private paused = false;
  private destroyed = false;
  private activated = false;
  private pumpGeneration = 0;

  // LiveKit stereo track state
  private lkSource: AudioSource | null = null;
  private lkTrack: LocalAudioTrack | null = null;
  private lkTrackSid: string | null = null;

  // Fallback / UDP resources
  private fallbackFfmpeg: ChildProcess | null = null;
  private udpEncoder: prism.opus.Encoder | null = null;
  private udpPacedStream: PassThrough | null = null;

  private readonly onConnectionDisconnect = (): void => {
    if (this.destroyed) return;
    this.stopAudio();
    this.emit('disconnected');
  };

  private readonly onConnectionError = (err: Error): void => {
    console.error(
      `[FluxerVoice guild=${this.guildId} channel=${this.channelId}]`,
      err?.message ?? err,
    );
    if (!this.destroyed && this.activated) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
    }
  };

  private readonly onConnectionMigrate = (
    oldConn: FluxerVoiceConnectionLike,
    newConn: LiveKitRtcConnection,
  ): void => {
    if (this.destroyed || this.connection !== oldConn) return;
    this.detachConnectionListeners(oldConn);
    this.connection = newConn;
    this.attachConnectionListeners(newConn);
    if (this.activeMixer && !this.activeMixer.destroyed) {
      const mixer = this.activeMixer;
      void this.rebindAudioOutput(mixer);
    }
  };

  constructor(options: FluxerVoiceTransportOptions) {
    super();
    this.guildId = options.guildId;
    this.channelId = options.channelId;
    this.channelName = options.channelName;
    this.voiceManager = options.voiceManager;
    this.channel = options.channel;
    this.isStageChannel = Boolean(options.isStageChannel);
    this.binaries = options.binaries;
    this.audioBitrateKbps = clampFluxerBitrateKbps(options.audioBitrateKbps);
  }

  async waitUntilReady(timeoutMs = 15_000): Promise<void> {
    if (this.destroyed) {
      throw new Error('加入語音頻道的請求已取消');
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`連線逾時 (${Math.round(timeoutMs / 1000)}s)`));
      }, timeoutMs);
      timer.unref?.();
    });

    try {
      const conn = await Promise.race([
        this.voiceManager.join(
          this.channel,
          this.isStageChannel ? { speaker: true } : undefined,
        ),
        timeoutPromise,
      ]);

      if (this.destroyed) {
        try {
          this.voiceManager.leaveChannel(this.channelId);
        } catch {
          // ignore
        }
        throw new Error('加入語音頻道的請求已取消');
      }

      this.connection = conn;
    } catch (err) {
      if ((err as Error).message === '加入語音頻道的請求已取消') {
        throw err;
      }
      throw new Error(`無法連線至語音頻道：${(err as Error).message}`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  activate(): void {
    if (this.destroyed || !this.connection || this.activated) return;
    this.activated = true;
    this.attachConnectionListeners(this.connection);
    this.voiceManager.on('connectionMigrate', this.onConnectionMigrate);
  }

  attachMixer(mixer: PcmMixerStream): void {
    if (this.destroyed || !this.connection) return;
    this.stopAudio();
    this.activeMixer = mixer;
    this.paused = false;
    void this.rebindAudioOutput(mixer);
  }

  stopAudio(): void {
    this.pumpGeneration++;
    this.activeMixer = null;
    this.paused = false;
    this.cleanupAudioOutputs();
  }

  pauseAudio(): void {
    if (this.destroyed || this.paused) return;
    this.paused = true;
    this.emit('paused');
  }

  unpauseAudio(): void {
    if (this.destroyed || !this.paused) return;
    this.paused = false;
    this.emit('playing');
  }

  destroy(sendGatewayLeave = true): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.pumpGeneration++;
    this.activeMixer = null;
    this.voiceManager.off('connectionMigrate', this.onConnectionMigrate);

    if (this.connection) {
      this.detachConnectionListeners(this.connection);
    }

    this.cleanupAudioOutputs();

    if (sendGatewayLeave) {
      try {
        this.voiceManager.leaveChannel(this.channelId);
      } catch {
        try {
          this.connection?.destroy();
        } catch {
          // ignore
        }
      }
    } else if (this.connection) {
      try {
        this.connection.destroy();
      } catch {
        // ignore
      }
    }
    this.connection = null;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  private attachConnectionListeners(conn: FluxerVoiceConnectionLike): void {
    conn.on('disconnect', this.onConnectionDisconnect);
    conn.on('error', this.onConnectionError);
  }

  private detachConnectionListeners(conn: FluxerVoiceConnectionLike): void {
    conn.off('disconnect', this.onConnectionDisconnect);
    conn.off('error', this.onConnectionError);
  }

  private cleanupAudioOutputs(): void {
    if (this.fallbackFfmpeg) {
      try {
        this.fallbackFfmpeg.kill('SIGKILL');
      } catch {
        // ignore
      }
      this.fallbackFfmpeg = null;
    }

    if (this.udpPacedStream) {
      try {
        this.udpPacedStream.destroy();
      } catch {
        // ignore
      }
      this.udpPacedStream = null;
    }

    if (this.udpEncoder) {
      try {
        this.udpEncoder.destroy();
      } catch {
        // ignore
      }
      this.udpEncoder = null;
    }

    const track = this.lkTrack;
    const source = this.lkSource;
    const trackSid = this.lkTrackSid;
    this.lkTrack = null;
    this.lkSource = null;
    this.lkTrackSid = null;

    if (trackSid && this.connection) {
      const room = extractLiveKitRoom(this.connection);
      void room?.localParticipant?.unpublishTrack?.(trackSid, true).catch(() => undefined);
    }
    if (track) {
      void track.close().catch(() => undefined);
    }
    if (source) {
      void source.close().catch(() => undefined);
    }

    if (this.connection) {
      try {
        this.connection.stop();
      } catch {
        // ignore
      }
    }
  }

  private async rebindAudioOutput(mixer: PcmMixerStream): Promise<void> {
    const gen = ++this.pumpGeneration;
    this.cleanupAudioOutputs();
    const conn = this.connection;
    if (!conn || this.destroyed || gen !== this.pumpGeneration) return;

    if (isLiveKitConnection(conn)) {
      const room = extractLiveKitRoom(conn);
      if (room?.localParticipant) {
        await this.runLiveKitStereoPump(mixer, room, gen);
        return;
      }
      console.warn(
        `[FluxerVoice guild=${this.guildId}] 無法取得 LiveKit Room 實例，降級使用 WebM/Opus 串流模式。`,
      );
      await this.runLiveKitWebmFallback(mixer, conn, gen);
      return;
    }

    await this.runUdpOpusPump(mixer, conn, gen);
  }

  private async readNextPcmFrame(
    mixer: PcmMixerStream,
    gen: number,
  ): Promise<Buffer | null> {
    while (!this.destroyed && gen === this.pumpGeneration) {
      if (this.paused) {
        await sleep(20);
        continue;
      }
      if (mixer.destroyed || mixer.readableEnded) {
        return null;
      }
      const chunk = mixer.read(PCM_FRAME_BYTES) as Buffer | null;
      if (chunk && chunk.length > 0) {
        return chunk;
      }
      if (mixer.readableEnded || mixer.destroyed) {
        return null;
      }
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          mixer.off('readable', done);
          mixer.off('end', done);
          mixer.off('close', done);
          mixer.off('error', done);
          clearTimeout(pollTimer);
          resolve();
        };
        mixer.once('readable', done);
        mixer.once('end', done);
        mixer.once('close', done);
        mixer.once('error', done);
        const pollTimer = setTimeout(done, 25);
        pollTimer.unref?.();
      });
    }
    return null;
  }

  private async runLiveKitStereoPump(
    mixer: PcmMixerStream,
    room: LiveKitRoomHandle,
    gen: number,
  ): Promise<void> {
    let source: AudioSource | null = null;
    let track: LocalAudioTrack | null = null;

    try {
      source = new AudioSource(PCM_SAMPLE_RATE, PCM_CHANNELS);
      track = LocalAudioTrack.createAudioTrack('audio', source);
      const bitrateBps = this.audioBitrateKbps * 1000;
      const publishOpts = new TrackPublishOptions({
        source: TrackSource.SOURCE_MICROPHONE,
        dtx: false,
        red: false,
        audioEncoding: {
          maxBitrate: BigInt(bitrateBps),
        },
      });
      const pub = (await room.localParticipant!.publishTrack(track, publishOpts)) as
        | { sid?: string; info?: { audioFeatures?: number[] } }
        | undefined;

      if (this.destroyed || gen !== this.pumpGeneration) {
        await track.close().catch(() => undefined);
        await source.close().catch(() => undefined);
        return;
      }

      this.lkSource = source;
      this.lkTrack = track;
      this.lkTrackSid = typeof pub?.sid === 'string' ? pub.sid : null;

      const audioFeatures = pub?.info?.audioFeatures;
      if (Array.isArray(audioFeatures)) {
        const hasStereo = audioFeatures.includes(0);
        const hasNoDtx = audioFeatures.includes(1);
        console.log(
          `[FluxerVoice guild=${this.guildId}] LiveKit 音軌已發佈 (${this.audioBitrateKbps} kbps, stereo=${hasStereo}, noDtx=${hasNoDtx}, red=false)`,
        );
      }

      let emittedPlaying = false;
      let nextTickAt = Date.now();

      while (!this.destroyed && gen === this.pumpGeneration) {
        if (this.paused) {
          nextTickAt = Date.now();
          await sleep(20);
          continue;
        }

        const chunk = await this.readNextPcmFrame(mixer, gen);
        if (!chunk) {
          break;
        }
        if (this.destroyed || gen !== this.pumpGeneration) {
          return;
        }

        const samples = bufferToInt16Stereo(chunk);
        const audioFrame = new AudioFrame(
          samples,
          PCM_SAMPLE_RATE,
          PCM_CHANNELS,
          PCM_SAMPLES_PER_FRAME,
        );

        // Keep LiveKit playout queue smoothly bounded (~40-100ms) without draining to 0ms
        if (source.queuedDuration > 120) {
          const backoffMs = Math.min(
            PCM_FRAME_MS * 2,
            Math.max(PCM_FRAME_MS, source.queuedDuration - 60),
          );
          await sleep(backoffMs);
        } else if (source.queuedDuration > 80) {
          await sleep(Math.round(PCM_FRAME_MS / 2));
        }

        if (this.destroyed || gen !== this.pumpGeneration) {
          return;
        }

        await source.captureFrame(audioFrame);

        if (!emittedPlaying) {
          emittedPlaying = true;
          this.emit('playing');
        }

        // Maintain monotonic 20ms pacing so mixer.getPrimaryPlayedMs() matches wall-clock time
        nextTickAt += PCM_FRAME_MS;
        const now = Date.now();
        if (nextTickAt - now > 2) {
          await sleep(nextTickAt - now);
        } else if (now - nextTickAt > 200) {
          nextTickAt = now;
        }
      }

      if (!this.destroyed && gen === this.pumpGeneration) {
        this.activeMixer = null;
        this.cleanupAudioOutputs();
        this.emit('idle');
      }
    } catch (err) {
      if (!this.destroyed && gen === this.pumpGeneration) {
        this.activeMixer = null;
        this.cleanupAudioOutputs();
        this.emit('error', err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private async runLiveKitWebmFallback(
    mixer: PcmMixerStream,
    conn: LiveKitRtcConnection,
    gen: number,
  ): Promise<void> {
    try {
      const ffmpegBin = this.binaries?.resolveFfmpeg() ?? 'ffmpeg';
      const proc = spawn(
        ffmpegBin,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          's16le',
          '-ar',
          String(PCM_SAMPLE_RATE),
          '-ac',
          String(PCM_CHANNELS),
          '-i',
          'pipe:0',
          '-c:a',
          'libopus',
          '-application',
          'audio',
          '-b:a',
          `${this.audioBitrateKbps}k`,
          '-frame_duration',
          '20',
          '-f',
          'webm',
          'pipe:1',
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      this.fallbackFfmpeg = proc;
      proc.stderr?.on('data', (d: Buffer) => {
        const msg = d.toString('utf8').trim();
        if (msg) console.warn(`[FluxerWebmFallback ${this.guildId}] ${msg}`);
      });

      void conn.play(proc.stdout!);

      let emittedPlaying = false;
      let nextTickAt = Date.now();
      while (!this.destroyed && gen === this.pumpGeneration) {
        const chunk = await this.readNextPcmFrame(mixer, gen);
        if (!chunk) break;
        if (!proc.stdin || proc.stdin.destroyed) break;
        proc.stdin.write(chunk);
        if (!emittedPlaying) {
          emittedPlaying = true;
          this.emit('playing');
        }
        nextTickAt += PCM_FRAME_MS;
        const waitMs = nextTickAt - Date.now();
        if (waitMs > 2) await sleep(waitMs);
        else if (waitMs < -200) nextTickAt = Date.now();
      }

      try {
        proc.stdin?.end();
      } catch {
        // ignore
      }

      if (!this.destroyed && gen === this.pumpGeneration) {
        this.activeMixer = null;
        this.cleanupAudioOutputs();
        this.emit('idle');
      }
    } catch (err) {
      if (!this.destroyed && gen === this.pumpGeneration) {
        this.activeMixer = null;
        this.cleanupAudioOutputs();
        this.emit('error', err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private async runUdpOpusPump(
    mixer: PcmMixerStream,
    conn: VoiceConnection,
    gen: number,
  ): Promise<void> {
    try {
      const pacedPcm = new PassThrough();
      const encoder = new prism.opus.Encoder({
        rate: PCM_SAMPLE_RATE,
        channels: PCM_CHANNELS,
        frameSize: PCM_SAMPLES_PER_FRAME,
        readableHighWaterMark: 2,
        writableHighWaterMark: PCM_FRAME_BYTES,
      } as ConstructorParameters<typeof prism.opus.Encoder>[0]);

      try {
        (encoder as unknown as { applyEncoderCTL?: (ctl: number, value: number) => void })
          .applyEncoderCTL?.(OPUS_SET_BITRATE_REQUEST, this.audioBitrateKbps * 1000);
      } catch {
        // ignore if underlying Opus binding doesn't support bitrate CTL
      }

      this.udpPacedStream = pacedPcm;
      this.udpEncoder = encoder;
      pacedPcm.pipe(encoder);
      conn.playOpus(encoder);

      let emittedPlaying = false;
      let nextTickAt = Date.now();
      while (!this.destroyed && gen === this.pumpGeneration) {
        const chunk = await this.readNextPcmFrame(mixer, gen);
        if (!chunk) break;
        if (pacedPcm.destroyed) break;
        pacedPcm.write(chunk);
        if (!emittedPlaying) {
          emittedPlaying = true;
          this.emit('playing');
        }
        nextTickAt += PCM_FRAME_MS;
        const waitMs = nextTickAt - Date.now();
        if (waitMs > 2) await sleep(waitMs);
        else if (waitMs < -200) nextTickAt = Date.now();
      }

      pacedPcm.end();

      if (!this.destroyed && gen === this.pumpGeneration) {
        this.activeMixer = null;
        this.cleanupAudioOutputs();
        this.emit('idle');
      }
    } catch (err) {
      if (!this.destroyed && gen === this.pumpGeneration) {
        this.activeMixer = null;
        this.cleanupAudioOutputs();
        this.emit('error', err instanceof Error ? err : new Error(String(err)));
      }
    }
  }
}
