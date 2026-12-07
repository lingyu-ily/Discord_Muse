import { Readable } from 'node:stream';

export const PCM_SAMPLE_RATE = 48_000;
export const PCM_CHANNELS = 2;
export const PCM_BYTES_PER_SAMPLE = 2;
export const PCM_FRAME_MS = 20;
export const PCM_SAMPLES_PER_FRAME = (PCM_SAMPLE_RATE * PCM_FRAME_MS) / 1000; // 960
export const PCM_FRAME_BYTES =
  PCM_SAMPLES_PER_FRAME * PCM_CHANNELS * PCM_BYTES_PER_SAMPLE; // 3840

export const MAX_DECK_BUFFER_BYTES = PCM_FRAME_BYTES * 8; // 160ms
export const RESUME_DECK_BUFFER_BYTES = PCM_FRAME_BYTES * 4; // 80ms
export const PAUSE_DRAIN_FRAMES = 4; // 80ms silence flush for low-latency Opus encoder

const SILENCE_PCM_FRAME = Buffer.alloc(PCM_FRAME_BYTES);

export type FadeCurve = 'cosine' | 'equal_power_in' | 'equal_power_out';

interface GainRamp {
  fromGain: number;
  toGain: number;
  totalSamples: number;
  elapsedSamples: number;
  curve: FadeCurve;
  onComplete?: () => void;
}

export interface PrimaryDeckOptions {
  stream: Readable;
  durationSec: number;
  seekOffsetSec: number;
  fadeInSec?: number;
  fadeInCurve?: FadeCurve;
  cleanup?: () => void;
}

export interface PcmMixerCallbacks {
  getApproachingEndLeadSec?: () => number;
  onPrimaryApproachingEnd?: (deckId: number, remainingSec: number) => void;
  onPrimaryEnded?: (deckId: number) => void;
  onAllDecksIdle?: () => void;
}

function clampInt16(sample: number): number {
  if (sample > 32767) return 32767;
  if (sample < -32768) return -32768;
  return sample;
}

export function evaluateFadeCurve(
  curve: FadeCurve,
  fromGain: number,
  toGain: number,
  progress: number,
): number {
  const t = Math.max(0, Math.min(1, progress));
  switch (curve) {
    case 'equal_power_in':
      return fromGain + (toGain - fromGain) * Math.sin((Math.PI / 2) * t);
    case 'equal_power_out':
      return toGain + (fromGain - toGain) * Math.cos((Math.PI / 2) * t);
    case 'cosine':
    default:
      return fromGain + (toGain - fromGain) * (0.5 - 0.5 * Math.cos(Math.PI * t));
  }
}

function createRamp(
  fromGain: number,
  toGain: number,
  durationSec: number,
  curve: FadeCurve,
  onComplete?: () => void,
): GainRamp | null {
  const totalSamples = Math.max(0, Math.round(durationSec * PCM_SAMPLE_RATE));
  if (totalSamples <= 0) {
    return null;
  }
  return {
    fromGain,
    toGain,
    totalSamples,
    elapsedSamples: 0,
    curve,
    onComplete,
  };
}

function stepRampSample(ramp: GainRamp): { gain: number; completed: boolean } {
  ramp.elapsedSamples++;
  if (ramp.elapsedSamples >= ramp.totalSamples) {
    return { gain: ramp.toGain, completed: true };
  }
  const progress = ramp.elapsedSamples / ramp.totalSamples;
  return {
    gain: evaluateFadeCurve(ramp.curve, ramp.fromGain, ramp.toGain, progress),
    completed: false,
  };
}

class MixerDeck {
  public readonly chunks: Buffer[] = [];
  public headOffset = 0;
  public bufferedBytes = 0;
  public hasReceivedData = false;
  public ended = false;
  public pausedUpstream = false;
  public framesConsumed = 0;
  public gain: number;
  public ramp: GainRamp | null = null;
  public approachingEndFired = false;
  public disposed = false;
  public onInPlaceFadeEnd: (() => void) | null = null;

  private readonly onData: (chunk: Buffer) => void;
  private readonly onEnd: () => void;
  private readonly onError: () => void;

  constructor(
    public readonly id: number,
    public readonly stream: Readable,
    public readonly durationSec: number,
    public readonly seekOffsetSec: number,
    initialGain: number,
    private readonly cleanup: (() => void) | undefined,
    private readonly onReadableActivity: () => void,
  ) {
    this.gain = initialGain;

    this.onData = (chunk: Buffer) => {
      if (this.disposed || chunk.length === 0) return;
      this.chunks.push(chunk);
      this.bufferedBytes += chunk.length;
      this.hasReceivedData = true;
      if (this.bufferedBytes >= MAX_DECK_BUFFER_BYTES && !this.pausedUpstream) {
        this.pausedUpstream = true;
        this.stream.pause();
      }
      this.onReadableActivity();
    };

    this.onEnd = () => {
      if (this.disposed) return;
      this.ended = true;
      this.onReadableActivity();
    };

    this.onError = () => {
      if (this.disposed) return;
      this.ended = true;
      this.onReadableActivity();
    };

    this.stream.on('data', this.onData);
    this.stream.once('end', this.onEnd);
    this.stream.once('close', this.onEnd);
    this.stream.on('error', this.onError);
  }

  canProvideFrame(): boolean {
    return this.bufferedBytes >= PCM_FRAME_BYTES || (this.ended && this.bufferedBytes > 0);
  }

  isExhausted(): boolean {
    return this.ended && this.bufferedBytes === 0;
  }

  readFrameInto(target: Buffer): number {
    let written = 0;
    while (written < PCM_FRAME_BYTES && this.chunks.length > 0) {
      const head = this.chunks[0];
      const available = head.length - this.headOffset;
      const toCopy = Math.min(PCM_FRAME_BYTES - written, available);
      head.copy(target, written, this.headOffset, this.headOffset + toCopy);
      written += toCopy;
      this.headOffset += toCopy;
      this.bufferedBytes -= toCopy;
      if (this.headOffset >= head.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }

    if (written < PCM_FRAME_BYTES) {
      target.fill(0, written, PCM_FRAME_BYTES);
    }

    if (written > 0) {
      this.framesConsumed++;
    }

    if (this.pausedUpstream && !this.ended && this.bufferedBytes <= RESUME_DECK_BUFFER_BYTES) {
      this.pausedUpstream = false;
      this.stream.resume();
    }

    return written;
  }

  getPlayedMs(): number {
    return this.framesConsumed * PCM_FRAME_MS;
  }

  getRemainingSec(): number | null {
    if (this.durationSec <= 0) return null;
    const elapsedSec = this.seekOffsetSec + this.getPlayedMs() / 1000;
    return Math.max(0, this.durationSec - elapsedSec);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.ended = true;
    this.ramp = null;
    this.onInPlaceFadeEnd = null;
    this.chunks.length = 0;
    this.headOffset = 0;
    this.bufferedBytes = 0;

    this.stream.off('data', this.onData);
    this.stream.off('end', this.onEnd);
    this.stream.off('close', this.onEnd);
    this.stream.off('error', this.onError);

    try {
      this.cleanup?.();
    } catch {
      // ignore cleanup failures
    }

    try {
      if (!this.stream.destroyed) {
        this.stream.destroy();
      }
    } catch {
      // ignore destroy failures
    }
  }
}

export class PcmMixerStream extends Readable {
  private nextDeckId = 1;
  private primaryDeck: MixerDeck | null = null;
  private fadingOutDecks: MixerDeck[] = [];

  private masterVolumeTarget: number;
  private masterVolumeCurrent: number;

  private pauseState: 'playing' | 'fading_to_pause' | 'draining_to_pause' | 'paused' = 'playing';
  private pauseGain = 1;
  private pauseRamp: GainRamp | null = null;
  private drainFramesRemaining = 0;
  private onPauseDrained: (() => void) | null = null;

  private holdOpenWhileBuffering = false;
  private idleNotified = false;
  private needsPush = false;
  private pumping = false;

  private readonly scratchBuffers: Buffer[] = [];

  constructor(
    initialMasterVolume = 1,
    private readonly callbacks: PcmMixerCallbacks = {},
  ) {
    super({ highWaterMark: 0 });
    const clamped = Math.max(0, Math.min(2, initialMasterVolume));
    this.masterVolumeTarget = clamped;
    this.masterVolumeCurrent = clamped;
  }

  setMasterVolume(linearGain: number): void {
    this.masterVolumeTarget = Math.max(0, Math.min(2, linearGain));
  }

  getMasterVolume(): number {
    return this.masterVolumeTarget;
  }

  setHoldOpenWhileBuffering(hold: boolean): void {
    this.holdOpenWhileBuffering = hold;
    if (hold) {
      this.idleNotified = false;
    }
    this.pump();
  }

  getPrimaryDeckId(): number | null {
    return this.primaryDeck?.id ?? null;
  }

  getPrimaryPlayedMs(): number {
    return this.primaryDeck ? this.primaryDeck.getPlayedMs() : 0;
  }

  getPrimaryRemainingSec(): number | null {
    return this.primaryDeck ? this.primaryDeck.getRemainingSec() : null;
  }

  hasActiveAudio(): boolean {
    return this.primaryDeck !== null || this.fadingOutDecks.length > 0;
  }

  getPauseState(): 'playing' | 'fading_to_pause' | 'draining_to_pause' | 'paused' {
    return this.pauseState;
  }

  setPrimaryDeck(options: PrimaryDeckOptions): number {
    if (this.primaryDeck) {
      this.primaryDeck.dispose();
      this.primaryDeck = null;
    }

    const fadeInSec = Math.max(0, options.fadeInSec ?? 0);
    const initialGain = fadeInSec > 0 ? 0 : 1;
    const deckId = this.nextDeckId++;

    const deck = new MixerDeck(
      deckId,
      options.stream,
      options.durationSec,
      options.seekOffsetSec,
      initialGain,
      options.cleanup,
      () => this.pump(),
    );

    if (fadeInSec > 0) {
      deck.ramp = createRamp(0, 1, fadeInSec, options.fadeInCurve ?? 'cosine');
    }

    this.primaryDeck = deck;
    this.holdOpenWhileBuffering = false;
    this.idleNotified = false;
    this.pump();
    return deckId;
  }

  demotePrimaryToFadeOut(fadeOutSec: number, curve: FadeCurve = 'equal_power_out'): number | null {
    const deck = this.primaryDeck;
    if (!deck) return null;

    this.primaryDeck = null;
    const sec = Math.max(0, fadeOutSec);

    if (sec <= 0 || deck.gain <= 0.0001) {
      deck.dispose();
      this.pump();
      return null;
    }

    // Cap older lingering fading-out decks to a quick 150ms tail so rapid skips don't pile up
    const capSamples = Math.round(0.15 * PCM_SAMPLE_RATE);
    for (const old of this.fadingOutDecks) {
      if (old.ramp) {
        const remaining = old.ramp.totalSamples - old.ramp.elapsedSamples;
        if (remaining > capSamples) {
          old.ramp = createRamp(old.gain, 0, 0.15, 'cosine');
        }
      } else {
        old.ramp = createRamp(old.gain, 0, 0.15, 'cosine');
      }
    }

    deck.ramp = createRamp(deck.gain, 0, sec, curve);
    this.fadingOutDecks.push(deck);
    this.idleNotified = false;
    this.pump();
    return deck.id;
  }

  fadeOutPrimaryInPlace(fadeOutSec: number, onComplete: () => void): boolean {
    const deck = this.primaryDeck;
    if (!deck) return false;

    const sec = Math.max(0, fadeOutSec);
    if (sec <= 0 || deck.gain <= 0.0001) {
      deck.dispose();
      this.primaryDeck = null;
      this.holdOpenWhileBuffering = true;
      onComplete();
      this.pump();
      return true;
    }

    deck.approachingEndFired = true;
    deck.onInPlaceFadeEnd = onComplete;
    deck.ramp = createRamp(deck.gain, 0, sec, 'cosine', () => {
      const cb = deck.onInPlaceFadeEnd;
      deck.onInPlaceFadeEnd = null;
      if (this.primaryDeck === deck) {
        deck.dispose();
        this.primaryDeck = null;
        this.holdOpenWhileBuffering = true;
      }
      cb?.();
    });
    this.pump();
    return true;
  }

  clearPrimaryDeck(): void {
    if (this.primaryDeck) {
      this.primaryDeck.dispose();
      this.primaryDeck = null;
    }
    this.pump();
  }

  clearAllDecks(): void {
    if (this.primaryDeck) {
      this.primaryDeck.dispose();
      this.primaryDeck = null;
    }
    for (const deck of this.fadingOutDecks) {
      deck.dispose();
    }
    this.fadingOutDecks = [];
    this.holdOpenWhileBuffering = false;
  }

  fadeOutForPause(durationSec: number, onDrained: () => void): void {
    if (this.pauseState === 'paused') {
      onDrained();
      return;
    }

    const effectiveSec = Math.max(0, durationSec) * this.pauseGain;
    this.onPauseDrained = onDrained;

    if (effectiveSec <= 0.005 || this.pauseGain <= 0.0001) {
      this.pauseGain = 0;
      this.pauseRamp = null;
      this.pauseState = 'draining_to_pause';
      this.drainFramesRemaining = PAUSE_DRAIN_FRAMES;
      this.pump();
      return;
    }

    this.pauseState = 'fading_to_pause';
    this.pauseRamp = createRamp(this.pauseGain, 0, effectiveSec, 'cosine');
    this.pump();
  }

  fadeInFromPause(durationSec: number): void {
    this.onPauseDrained = null;
    this.drainFramesRemaining = 0;

    if (this.pauseState === 'paused' || this.pauseState === 'draining_to_pause') {
      this.pauseGain = 0;
    }

    this.pauseState = 'playing';
    const remainingRatio = Math.max(0, 1 - this.pauseGain);
    const effectiveSec = Math.max(0, durationSec) * remainingRatio;

    if (effectiveSec <= 0.005 || remainingRatio <= 0.0001) {
      this.pauseGain = 1;
      this.pauseRamp = null;
    } else {
      this.pauseRamp = createRamp(this.pauseGain, 1, effectiveSec, 'cosine');
    }

    this.pump();
  }

  pauseImmediate(): void {
    this.onPauseDrained = null;
    this.pauseRamp = null;
    this.drainFramesRemaining = 0;
    this.pauseState = 'paused';
  }

  resumeImmediate(): void {
    this.onPauseDrained = null;
    this.pauseRamp = null;
    this.drainFramesRemaining = 0;
    this.pauseGain = 1;
    this.pauseState = 'playing';
    this.pump();
  }

  override _read(): void {
    this.needsPush = true;
    this.pump();
  }

  override _destroy(err: Error | null, cb: (error?: Error | null) => void): void {
    this.onPauseDrained = null;
    this.clearAllDecks();
    cb(err);
  }

  private getScratchBuffer(index: number): Buffer {
    while (this.scratchBuffers.length <= index) {
      this.scratchBuffers.push(Buffer.allocUnsafe(PCM_FRAME_BYTES));
    }
    return this.scratchBuffers[index];
  }

  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;

    try {
      while (this.needsPush && !this.destroyed && !this.readableEnded) {
        if (this.pauseState === 'paused') {
          break;
        }

        if (this.pauseState === 'draining_to_pause') {
          this.drainFramesRemaining--;
          this.needsPush = false;
          this.push(Buffer.from(SILENCE_PCM_FRAME));
          if (this.drainFramesRemaining <= 0) {
            this.pauseState = 'paused';
            const cb = this.onPauseDrained;
            this.onPauseDrained = null;
            cb?.();
            break;
          }
          continue;
        }

        // Prune exhausted fading-out decks
        if (this.fadingOutDecks.length > 0) {
          const alive: MixerDeck[] = [];
          for (const d of this.fadingOutDecks) {
            if (d.isExhausted()) {
              d.dispose();
            } else {
              alive.push(d);
            }
          }
          this.fadingOutDecks = alive;
        }

        // Check if primary deck reached EOF
        if (this.primaryDeck && this.primaryDeck.isExhausted()) {
          const endedDeck = this.primaryDeck;
          const endedId = endedDeck.id;
          const inPlaceCb = endedDeck.onInPlaceFadeEnd;
          endedDeck.onInPlaceFadeEnd = null;
          endedDeck.dispose();
          this.primaryDeck = null;
          if (inPlaceCb) {
            this.holdOpenWhileBuffering = true;
            inPlaceCb();
          } else {
            this.callbacks.onPrimaryEnded?.(endedId);
          }
          // Re-evaluate loop because onPrimaryEnded may have installed a new deck or holdOpen
          continue;
        }

        const primary = this.primaryDeck;
        const readyFadeOuts = this.fadingOutDecks.filter((d) => d.canProvideFrame());

        let includePrimary = false;
        if (primary) {
          if (primary.canProvideFrame()) {
            includePrimary = true;
          } else if (!primary.hasReceivedData && readyFadeOuts.length > 0) {
            // Primary FFmpeg is still starting up; keep fading-out tracks smooth without stalling
            includePrimary = false;
          } else {
            // Wait for primary FFmpeg to emit more PCM bytes
            break;
          }
        } else if (this.fadingOutDecks.length > 0) {
          if (readyFadeOuts.length === 0) {
            // Wait for fading-out deck data
            break;
          }
        } else if (this.holdOpenWhileBuffering) {
          this.needsPush = false;
          this.push(Buffer.from(SILENCE_PCM_FRAME));
          continue;
        } else {
          if (!this.idleNotified) {
            this.idleNotified = true;
            this.callbacks.onAllDecksIdle?.();
          }
          break;
        }

        const activeDecks: MixerDeck[] = [];
        if (includePrimary && primary) {
          activeDecks.push(primary);
        }
        for (const d of readyFadeOuts) {
          activeDecks.push(d);
        }

        const deckBuffers: Buffer[] = [];
        for (let i = 0; i < activeDecks.length; i++) {
          const buf = this.getScratchBuffer(i);
          activeDecks[i].readFrameInto(buf);
          deckBuffers.push(buf);
        }

        const outBuf = this.mixFrame(activeDecks, deckBuffers);

        // Process post-frame deck ramp completions
        const completedCallbacks: Array<() => void> = [];
        const remainingFadeOuts: MixerDeck[] = [];
        for (const d of this.fadingOutDecks) {
          if (d.gain <= 0.0001 && !d.ramp) {
            d.dispose();
          } else if (d.isExhausted()) {
            d.dispose();
          } else {
            remainingFadeOuts.push(d);
          }
        }
        this.fadingOutDecks = remainingFadeOuts;

        if (this.pendingDeckCallbacks.length > 0) {
          completedCallbacks.push(...this.pendingDeckCallbacks);
          this.pendingDeckCallbacks.length = 0;
        }

        // Check approaching-end trigger for primary deck
        let approachingTrigger: { deckId: number; remainingSec: number } | null = null;
        if (
          this.primaryDeck &&
          includePrimary &&
          !this.primaryDeck.approachingEndFired &&
          this.primaryDeck.durationSec > 0
        ) {
          const leadSec = this.callbacks.getApproachingEndLeadSec?.() ?? 0;
          const remainingSec = this.primaryDeck.getRemainingSec();
          if (leadSec > 0 && remainingSec !== null && remainingSec <= leadSec) {
            this.primaryDeck.approachingEndFired = true;
            approachingTrigger = { deckId: this.primaryDeck.id, remainingSec };
          }
        }

        // Transition pause fade-out into drain phase when gain reaches 0
        if (this.pauseState === 'fading_to_pause' && !this.pauseRamp && this.pauseGain <= 0.0001) {
          this.pauseGain = 0;
          this.pauseState = 'draining_to_pause';
          this.drainFramesRemaining = PAUSE_DRAIN_FRAMES;
        }

        this.needsPush = false;
        this.push(outBuf);

        for (const cb of completedCallbacks) {
          cb();
        }
        if (approachingTrigger) {
          this.callbacks.onPrimaryApproachingEnd?.(
            approachingTrigger.deckId,
            approachingTrigger.remainingSec,
          );
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  private readonly pendingDeckCallbacks: Array<() => void> = [];

  private mixFrame(activeDecks: MixerDeck[], deckBuffers: Buffer[]): Buffer {
    const outBuf = Buffer.allocUnsafe(PCM_FRAME_BYTES);
    const volStart = this.masterVolumeCurrent;
    const volDelta = this.masterVolumeTarget - volStart;
    const deckCount = activeDecks.length;

    for (let s = 0; s < PCM_SAMPLES_PER_FRAME; s++) {
      const vol = volDelta === 0 ? volStart : volStart + (volDelta * (s + 1)) / PCM_SAMPLES_PER_FRAME;

      if (this.pauseRamp) {
        const res = stepRampSample(this.pauseRamp);
        this.pauseGain = res.gain;
        if (res.completed) {
          const cb = this.pauseRamp.onComplete;
          this.pauseRamp = null;
          if (cb) this.pendingDeckCallbacks.push(cb);
        }
      }

      const masterGain = vol * this.pauseGain;
      const byteOffset = s * 4;
      let sumL = 0;
      let sumR = 0;

      for (let d = 0; d < deckCount; d++) {
        const deck = activeDecks[d];
        if (deck.ramp) {
          const res = stepRampSample(deck.ramp);
          deck.gain = res.gain;
          if (res.completed) {
            const cb = deck.ramp.onComplete;
            deck.ramp = null;
            if (cb) this.pendingDeckCallbacks.push(cb);
          }
        }
        const g = deck.gain;
        if (g > 0) {
          const buf = deckBuffers[d];
          sumL += buf.readInt16LE(byteOffset) * g;
          sumR += buf.readInt16LE(byteOffset + 2) * g;
        }
      }

      outBuf.writeInt16LE(clampInt16(Math.round(sumL * masterGain)), byteOffset);
      outBuf.writeInt16LE(clampInt16(Math.round(sumR * masterGain)), byteOffset + 2);
    }

    this.masterVolumeCurrent = this.masterVolumeTarget;
    return outBuf;
  }
}
