export interface EmptyChannelCallbacks {
  isPlaying: () => boolean;
  onPauseForEmpty: () => void;
  onResumeOnRejoin: () => void;
  onLeaveTimeout: () => void;
  onStateChange: () => void;
}

export interface EmptyChannelSettings {
  timeoutSec: number;
  autoResumeOnRejoin: boolean;
}

/**
 * Deterministic state machine for:
 * 1. Immediately pausing playback when the voice channel becomes empty (0 non-bot humans).
 * 2. Starting the auto-leave countdown ONLY while the channel is empty.
 * 3. Cancelling the countdown (and optionally resuming) as soon as any human joins back.
 */
export class EmptyChannelController {
  private connected = false;
  private humanCount = 0;
  private pausedByEmptyChannel = false;
  private emptyLeaveAt: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly getSettings: () => EmptyChannelSettings,
    private readonly callbacks: EmptyChannelCallbacks,
  ) {}

  getHumanCount(): number {
    return this.humanCount;
  }

  isPausedByEmptyChannel(): boolean {
    return this.pausedByEmptyChannel;
  }

  getEmptyLeaveAt(): number | null {
    return this.emptyLeaveAt;
  }

  beginConnection(humanCount: number): void {
    // Keep the empty-pause flag for auto-resume once the new connection is ready.
    this.connected = false;
    this.updateHumanCount(humanCount);
  }

  setConnected(connected: boolean, initialHumanCount = 0): void {
    this.connected = connected;
    if (!connected) {
      this.clearTimer();
      this.humanCount = 0;
      this.pausedByEmptyChannel = false;
      this.callbacks.onStateChange();
      return;
    }
    this.updateHumanCount(initialHumanCount);
  }

  updateHumanCount(humanCount: number): void {
    const wasEmpty = this.humanCount === 0;
    const safeCount = Math.max(0, Math.floor(humanCount));
    this.humanCount = safeCount;

    if (!this.connected) {
      this.clearTimer();
      return;
    }

    if (safeCount === 0) {
      // Pause playback immediately if currently playing
      if (this.callbacks.isPlaying()) {
        this.pausedByEmptyChannel = true;
        this.callbacks.onPauseForEmpty();
      }

      // Start empty-channel leave countdown ONLY when empty and not already counting
      const { timeoutSec } = this.getSettings();
      if (timeoutSec > 0 && !this.timer) {
        this.startTimer(timeoutSec);
      }
      this.callbacks.onStateChange();
    } else {
      // Human present: never count down leave timer
      const hadTimer = this.timer !== null || this.emptyLeaveAt !== null;
      this.clearTimer();

      const wasPausedByEmpty = this.pausedByEmptyChannel;
      this.pausedByEmptyChannel = false;

      if (wasPausedByEmpty && this.getSettings().autoResumeOnRejoin) {
        this.callbacks.onResumeOnRejoin();
      } else if (wasEmpty || hadTimer || wasPausedByEmpty) {
        this.callbacks.onStateChange();
      }
    }
  }

  onManualResume(): void {
    this.pausedByEmptyChannel = false;
  }

  onSettingsChanged(): void {
    if (!this.connected || this.humanCount > 0) {
      this.clearTimer();
      return;
    }
    const { timeoutSec } = this.getSettings();
    this.clearTimer();
    if (timeoutSec > 0) {
      this.startTimer(timeoutSec);
    }
    this.callbacks.onStateChange();
  }

  dispose(): void {
    this.connected = false;
    this.clearTimer();
  }

  private startTimer(timeoutSec: number): void {
    this.clearTimer();
    const delayMs = Math.max(100, timeoutSec * 1000);
    this.emptyLeaveAt = Date.now() + delayMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.emptyLeaveAt = null;
      if (this.connected && this.humanCount === 0) {
        this.callbacks.onLeaveTimeout();
      }
    }, delayMs);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.emptyLeaveAt = null;
  }
}
