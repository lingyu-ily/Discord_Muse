import { EventEmitter } from 'node:events';
import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
  type AudioPlayer,
  type AudioResource,
  type DiscordGatewayAdapterCreator,
  type VoiceConnection,
} from '@discordjs/voice';
import prism from 'prism-media';
import {
  PCM_CHANNELS,
  PCM_FRAME_BYTES,
  PCM_SAMPLE_RATE,
  PCM_SAMPLES_PER_FRAME,
  type PcmMixerStream,
} from './pcmMixer.js';
import type { VoiceTransport } from './voiceTransport.js';

const AUDIO_PLAYER_MAX_MISSED_FRAMES = 750; // 15s tolerance for FFmpeg startup, single-pass loudnorm, and HTTP reconnects

export interface DiscordVoiceTransportOptions {
  guildId: string;
  channelId: string;
  channelName: string;
  adapterCreator: DiscordGatewayAdapterCreator;
}

export class DiscordVoiceTransport extends EventEmitter implements VoiceTransport {
  public readonly channelId: string;
  public readonly channelName: string;

  private readonly guildId: string;
  private readonly audioPlayer: AudioPlayer;
  private readonly connection: VoiceConnection;
  private currentResource: AudioResource | null = null;
  private opusEncoder: prism.opus.Encoder | null = null;
  private destroyed = false;
  private suppressNextIdle = false;

  constructor(options: DiscordVoiceTransportOptions) {
    super();
    this.guildId = options.guildId;
    this.channelId = options.channelId;
    this.channelName = options.channelName;

    this.audioPlayer = createAudioPlayer({
      behaviors: {
        noSubscriber: NoSubscriberBehavior.Pause,
        maxMissedFrames: AUDIO_PLAYER_MAX_MISSED_FRAMES,
      },
    });

    this.connection = joinVoiceChannel({
      channelId: options.channelId,
      guildId: options.guildId,
      adapterCreator: options.adapterCreator,
      selfDeaf: true,
      selfMute: false,
    });

    this.connection.on('error', (err) => {
      console.error(
        `[VoiceConnection guild=${this.guildId} channel=${this.channelId} state=${this.connection.state.status}]`,
        err.message,
      );
    });

    this.connection.on(VoiceConnectionStatus.Disconnected, async () => {
      if (this.destroyed) return;
      try {
        await Promise.race([
          entersState(this.connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(this.connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch {
        if (!this.destroyed) {
          this.emit('disconnected');
        }
      }
    });

    this.connection.on(VoiceConnectionStatus.Destroyed, () => {
      this.destroyed = true;
    });

    this.audioPlayer.on(AudioPlayerStatus.Playing, () => {
      if (!this.destroyed) {
        this.emit('playing');
      }
    });

    this.audioPlayer.on(AudioPlayerStatus.Paused, () => {
      if (!this.destroyed) {
        this.emit('paused');
      }
    });

    this.audioPlayer.on(AudioPlayerStatus.Idle, () => {
      if (this.suppressNextIdle) {
        this.suppressNextIdle = false;
        return;
      }
      this.cleanupEncoder();
      if (!this.destroyed) {
        this.emit('idle');
      }
    });

    this.audioPlayer.on('error', (err) => {
      this.cleanupEncoder();
      if (!this.destroyed) {
        this.emit('error', err);
      }
    });
  }

  async waitUntilReady(timeoutMs = 15_000): Promise<void> {
    try {
      await entersState(this.connection, VoiceConnectionStatus.Ready, timeoutMs);
    } catch (err) {
      throw new Error(`無法連線至語音頻道：${(err as Error).message}`);
    }
  }

  activate(): void {
    if (this.destroyed) return;
    this.connection.subscribe(this.audioPlayer);
  }

  attachMixer(mixer: PcmMixerStream): void {
    if (this.destroyed) return;
    this.cleanupEncoder();

    const encoder = new prism.opus.Encoder({
      rate: PCM_SAMPLE_RATE,
      channels: PCM_CHANNELS,
      frameSize: PCM_SAMPLES_PER_FRAME,
      readableHighWaterMark: 2,
      writableHighWaterMark: PCM_FRAME_BYTES,
    } as ConstructorParameters<typeof prism.opus.Encoder>[0]);

    encoder.on('error', (err) => {
      console.warn(`[OpusEncoder ${this.guildId}] stream error:`, err.message);
    });

    mixer.pipe(encoder);

    const resource = createAudioResource(encoder, {
      inputType: StreamType.Opus,
      silencePaddingFrames: 5,
    });

    this.opusEncoder = encoder;
    this.currentResource = resource;
    this.suppressNextIdle = false;
    this.audioPlayer.play(resource);
  }

  stopAudio(): void {
    this.suppressNextIdle = true;
    this.audioPlayer.stop(true);
    this.cleanupEncoder();
  }

  pauseAudio(): void {
    this.audioPlayer.pause(true);
  }

  unpauseAudio(): void {
    this.audioPlayer.unpause();
  }

  destroy(sendGatewayLeave = true): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.suppressNextIdle = true;
    try {
      this.audioPlayer.stop(true);
    } catch {
      // ignore
    }
    this.cleanupEncoder();
    try {
      if (this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
        this.connection.destroy(sendGatewayLeave);
      }
    } catch {
      // ignore
    }
  }

  isDestroyed(): boolean {
    return this.destroyed || this.connection.state.status === VoiceConnectionStatus.Destroyed;
  }

  private cleanupEncoder(): void {
    if (this.opusEncoder) {
      try {
        this.opusEncoder.destroy();
      } catch {
        // ignore
      }
      this.opusEncoder = null;
    }
    this.currentResource = null;
  }
}
