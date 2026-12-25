import type { EventEmitter } from 'node:events';
import type { PcmMixerStream } from './pcmMixer.js';

export interface VoiceTransportEvents {
  playing: [];
  paused: [];
  idle: [];
  error: [err: Error];
  disconnected: [];
}

/**
 * Platform-agnostic voice transport interface consumed by GuildPlayer.
 * Implementations adapt PcmMixerStream (48kHz stereo Int16 PCM, 20ms frames)
 * to Discord (@discordjs/voice) or Fluxer (@fluxerjs/voice LiveKit / UDP).
 */
export interface VoiceTransport extends EventEmitter {
  readonly channelId: string;
  readonly channelName: string;

  /** Wait until the underlying voice session is ready to send audio. */
  waitUntilReady(timeoutMs?: number): Promise<void>;

  /**
   * Finalize attachment after waitUntilReady() succeeds and GuildPlayer confirms
   * this transport has not been superseded by a newer join request.
   */
  activate(): void;

  /** Connect a PcmMixerStream as the live audio source. */
  attachMixer(mixer: PcmMixerStream): void;

  /** Stop sending audio without disconnecting from the voice channel. */
  stopAudio(): void;

  /** Pause audio transmission (freezes mixer progression). */
  pauseAudio(): void;

  /** Resume audio transmission after pauseAudio(). */
  unpauseAudio(): void;

  /** Disconnect and release all voice resources. */
  destroy(sendGatewayLeave?: boolean): void;

  /** Returns true once destroy() has been called or the transport is permanently closed. */
  isDestroyed(): boolean;
}
