import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { BinaryManager } from '../src/audio/binaryManager.js';
import { CacheManager } from '../src/audio/cacheManager.js';
import { FluxerVoiceTransport } from '../src/audio/fluxerVoiceTransport.js';
import { GuildPlayer } from '../src/audio/guildPlayer.js';
import { PCM_FRAME_BYTES, PcmMixerStream } from '../src/audio/pcmMixer.js';
import type { VoiceTransport } from '../src/audio/voiceTransport.js';
import { YtDlpService } from '../src/audio/ytdlp.js';
import { TrackSource, dispose as disposeLiveKit, type TrackPublishOptions } from '@livekit/rtc-node';
import { AppDatabase } from '../src/db/repositories.js';
import type { Track } from '../src/types/music.js';

function openTestAudio(frameCount = 40) {
  const stdout = new PassThrough();
  const frame = Buffer.alloc(PCM_FRAME_BYTES);
  for (let i = 0; i < PCM_FRAME_BYTES; i += 2) {
    frame.writeInt16LE(1234, i);
  }
  for (let n = 0; n < frameCount; n++) {
    stdout.write(frame);
  }
  return { stdout, cleanup: () => stdout.destroy() };
}

class FakeFluxerTransport extends EventEmitter implements VoiceTransport {
  public readonly receivedFrames: Buffer[] = [];
  public paused = false;
  public activated = false;
  public destroyedFlag = false;
  private mixer: PcmMixerStream | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    public readonly channelId: string,
    public readonly channelName: string,
    private readonly failReadyWith?: Error,
  ) {
    super();
  }

  async waitUntilReady(): Promise<void> {
    if (this.failReadyWith) {
      throw this.failReadyWith;
    }
  }

  activate(): void {
    this.activated = true;
  }

  attachMixer(mixer: PcmMixerStream): void {
    this.stopAudio();
    this.mixer = mixer;
    this.paused = false;
    let emittedPlaying = false;
    this.timer = setInterval(() => {
      if (this.destroyedFlag || this.paused || !this.mixer) return;
      const chunk = this.mixer.read(PCM_FRAME_BYTES) as Buffer | null;
      if (chunk && chunk.length > 0) {
        this.receivedFrames.push(chunk);
        if (!emittedPlaying) {
          emittedPlaying = true;
          this.emit('playing');
        }
      } else if (this.mixer.readableEnded || this.mixer.destroyed) {
        this.stopAudio();
        this.emit('idle');
      }
    }, 5);
    this.timer.unref?.();
  }

  stopAudio(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.mixer = null;
    this.paused = false;
  }

  pauseAudio(): void {
    this.paused = true;
    this.emit('paused');
  }

  unpauseAudio(): void {
    this.paused = false;
    this.emit('playing');
  }

  destroy(): void {
    this.destroyedFlag = true;
    this.stopAudio();
  }

  isDestroyed(): boolean {
    return this.destroyedFlag;
  }
}

function createFluxerPlayer(t: TestContext, guildId = 'fluxer:999') {
  const root = mkdtempSync(path.join(tmpdir(), 'muse-fluxer-voice-'));
  const db = new AppDatabase(':memory:');
  db.updateGlobalSettings({ cacheEnabled: false });
  const binaries = new BinaryManager(path.join(root, 'bin'));
  const ytdlp = new YtDlpService(binaries, () => '');
  const cache = new CacheManager(db, path.join(root, 'cache'), ytdlp);
  const player = new GuildPlayer(guildId, db, cache, ytdlp, binaries);
  t.mock.method(ytdlp, 'getDirectStreamUrl', async () => 'test-audio');
  const audioSource = player as unknown as { spawnFfmpegForInput: typeof openTestAudio };
  t.mock.method(audioSource, 'spawnFfmpegForInput', () => openTestAudio(40));
  t.after(() => {
    player.dispose();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { player, db };
}

function makeTrack(id: string): Track {
  return {
    id,
    trackKey: `yt:${id}`,
    title: `Track ${id}`,
    author: 'Tester',
    url: `https://example.com/${id}`,
    durationSec: 120,
    thumbnail: null,
    source: 'youtube',
    requesterId: 'u1',
    requesterName: 'Alice',
    addedAt: Date.now(),
    cacheState: 'idle',
    cacheProgress: 0,
  };
}

test('GuildPlayer plays stereo PCM frames, pauses, resumes, and requeues on Fluxer disconnect', async (t) => {
  const { player } = createFluxerPlayer(t, 'fluxer:1001');
  const transport = new FakeFluxerTransport('vc-1', 'Fluxer Lounge');

  await player.join({
    platform: 'fluxer',
    channelId: 'vc-1',
    channelName: 'Fluxer Lounge',
    humanCount: 2,
    createTransport: () => transport,
  });

  assert.equal(transport.activated, true);
  assert.equal(player.getVoiceChannelId(), 'vc-1');

  player.enqueue([makeTrack('a'), makeTrack('b')]);

  // Wait until at least 3 stereo 48kHz PCM frames have been pulled by the transport
  await new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('Timed out waiting for PCM frames')), 3000);
    const check = setInterval(() => {
      if (transport.receivedFrames.length >= 3) {
        clearTimeout(deadline);
        clearInterval(check);
        resolve();
      }
    }, 10);
  });

  assert.equal(player.getSnapshot().status, 'playing');
  assert.equal(transport.receivedFrames[0].length, PCM_FRAME_BYTES);

  // Immediate pause & resume
  assert.equal(player.pause({ immediate: true }), true);
  assert.equal(transport.paused, true);
  assert.equal(player.getSnapshot().status, 'paused');

  assert.equal(player.resume(), true);
  assert.equal(transport.paused, false);
  assert.equal(player.getSnapshot().status, 'playing');

  // External disconnect puts current track back at head of queue
  transport.emit('disconnected');
  assert.equal(player.getVoiceChannelId(), null);
  assert.deepEqual(
    player.getQueue().map((q) => q.id),
    ['a', 'b'],
  );
});

test('FluxerVoiceTransport cleans up on UDP VoiceConnection playOpus and disconnect', async () => {
  const fakeConn = Object.assign(new EventEmitter(), {
    playedOpusStream: null as NodeJS.ReadableStream | null,
    stopped: false,
    destroyed: false,
    playOpus(stream: NodeJS.ReadableStream) {
      this.playedOpusStream = stream;
    },
    stop() {
      this.stopped = true;
    },
    destroy() {
      this.destroyed = true;
    },
  });

  const leftChannels: string[] = [];
  const fakeVoiceManager = Object.assign(new EventEmitter(), {
    async join() {
      return fakeConn as unknown as never;
    },
    leaveChannel(channelId: string) {
      leftChannels.push(channelId);
    },
  });

  const transport = new FluxerVoiceTransport({
    guildId: 'fluxer:2002',
    channelId: 'vc-udp',
    channelName: 'UDP Room',
    voiceManager: fakeVoiceManager as unknown as never,
    channel: { id: 'vc-udp', name: 'UDP Room' } as unknown as never,
  });

  await transport.waitUntilReady(2000);
  transport.activate();

  const disconnected = new Promise<void>((resolve) => {
    transport.once('disconnected', resolve);
  });
  fakeConn.emit('disconnect');
  await disconnected;

  transport.destroy(true);
  assert.deepEqual(leftChannels, ['vc-udp']);
  assert.equal(transport.isDestroyed(), true);
});

test('FluxerVoiceTransport publishes LiveKit audio track with dtx=false, red=false, and configured bitrate', async (t) => {
  t.after(async () => {
    await disposeLiveKit();
  });
  let capturedOptions: TrackPublishOptions | undefined;
  let unpublishedSid: string | null = null;

  const fakeRoom = {
    isConnected: true,
    localParticipant: {
      async publishTrack(_track: unknown, options?: TrackPublishOptions) {
        capturedOptions = options;
        return { sid: 'TR_TEST_AUDIO', info: { audioFeatures: [0, 1] } };
      },
      async unpublishTrack(trackSid: string) {
        unpublishedSid = trackSid;
      },
    },
  };

  const fakeLiveKitConn = Object.assign(new EventEmitter(), {
    room: fakeRoom,
    isConnected: () => true,
    stop() {
      // noop
    },
    destroy() {
      // noop
    },
  });

  const fakeVoiceManager = Object.assign(new EventEmitter(), {
    async join() {
      return fakeLiveKitConn as unknown as never;
    },
    leaveChannel() {
      // noop
    },
  });

  const transport = new FluxerVoiceTransport({
    guildId: 'fluxer:3003',
    channelId: 'vc-lk',
    channelName: 'LiveKit HiFi',
    voiceManager: fakeVoiceManager as unknown as never,
    channel: { id: 'vc-lk', name: 'LiveKit HiFi' } as unknown as never,
    audioBitrateKbps: 320,
  });

  await transport.waitUntilReady(2000);
  transport.activate();

  const mixer = new PcmMixerStream();
  const playing = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for LiveKit publish')), 4000);
    transport.once('playing', () => {
      clearTimeout(timer);
      resolve();
    });
    transport.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  const { stdout, cleanup } = openTestAudio(5);
  mixer.setPrimaryDeck({
    stream: stdout,
    durationSec: 10,
    seekOffsetSec: 0,
    cleanup,
  });

  transport.attachMixer(mixer);
  await playing;

  assert.ok(capturedOptions);
  assert.equal(capturedOptions.source, TrackSource.SOURCE_MICROPHONE);
  assert.equal(capturedOptions.dtx, false);
  assert.equal(capturedOptions.red, false);
  assert.equal(capturedOptions.audioEncoding?.maxBitrate, 320_000n);

  transport.destroy(false);
  mixer.destroy();
  assert.equal(unpublishedSid, 'TR_TEST_AUDIO');
});
