import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import prism from 'prism-media';
import {
  PAUSE_DRAIN_FRAMES,
  PCM_CHANNELS,
  PCM_FRAME_BYTES,
  PCM_SAMPLE_RATE,
  PCM_SAMPLES_PER_FRAME,
  PcmMixerStream,
  evaluateFadeCurve,
} from '../src/audio/pcmMixer.js';

function createConstantPcmStream(sampleValue: number, totalFrames: number): Readable {
  const stream = new PassThrough();
  const frame = Buffer.alloc(PCM_FRAME_BYTES);
  for (let s = 0; s < PCM_SAMPLES_PER_FRAME; s++) {
    frame.writeInt16LE(sampleValue, s * 4);
    frame.writeInt16LE(sampleValue, s * 4 + 2);
  }
  for (let i = 0; i < totalFrames; i++) {
    stream.write(Buffer.from(frame));
  }
  stream.end();
  return stream;
}

function readOneFrame(mixer: PcmMixerStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const existing = mixer.read() as Buffer | null;
    if (existing && existing.length === PCM_FRAME_BYTES) {
      resolve(existing);
      return;
    }
    const onReadable = () => {
      const chunk = mixer.read() as Buffer | null;
      if (chunk && chunk.length === PCM_FRAME_BYTES) {
        cleanup();
        resolve(chunk);
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      mixer.off('readable', onReadable);
      mixer.off('error', onError);
    };
    mixer.on('readable', onReadable);
    mixer.on('error', onError);
  });
}

function frameAvgAbsSample(frame: Buffer): number {
  let sum = 0;
  for (let s = 0; s < PCM_SAMPLES_PER_FRAME; s++) {
    sum += Math.abs(frame.readInt16LE(s * 4));
  }
  return sum / PCM_SAMPLES_PER_FRAME;
}

test('evaluateFadeCurve satisfies boundary values and equal-power invariant', () => {
  assert.equal(evaluateFadeCurve('cosine', 0, 1, 0), 0);
  assert.equal(evaluateFadeCurve('cosine', 0, 1, 1), 1);
  assert.ok(Math.abs(evaluateFadeCurve('cosine', 0, 1, 0.5) - 0.5) < 1e-6);

  for (const t of [0, 0.25, 0.5, 0.75, 1]) {
    const gIn = evaluateFadeCurve('equal_power_in', 0, 1, t);
    const gOut = evaluateFadeCurve('equal_power_out', 1, 0, t);
    assert.ok(Math.abs(gIn * gIn + gOut * gOut - 1) < 1e-6, `Equal-power failed at t=${t}`);
  }
});

test('PcmMixerStream applies master volume scaling and saturates Int16 without overflow', async () => {
  const mixer = new PcmMixerStream(1.5);
  mixer.setPrimaryDeck({
    stream: createConstantPcmStream(25000, 10),
    durationSec: 10,
    seekOffsetSec: 0,
  });

  const f1 = await readOneFrame(mixer);
  // 25000 * 1.5 = 37500 -> clamped to 32767
  assert.equal(f1.readInt16LE(0), 32767);
  assert.equal(f1.readInt16LE(2), 32767);

  mixer.setMasterVolume(0.5);
  await readOneFrame(mixer); // 1 frame smooth transition
  const f3 = await readOneFrame(mixer);
  assert.equal(f3.readInt16LE(0), 12500);

  mixer.destroy();
});

test('Pause fade-out monotonically decreases to silence, drains without advancing deck, and resumes with fade-in', async () => {
  const mixer = new PcmMixerStream(1);
  mixer.setPrimaryDeck({
    stream: createConstantPcmStream(20000, 100),
    durationSec: 10,
    seekOffsetSec: 0,
  });

  // Read 2 normal frames
  const normal = await readOneFrame(mixer);
  assert.equal(normal.readInt16LE(0), 20000);
  await readOneFrame(mixer);

  // Fade out for pause over 0.1s (= 5 frames)
  let drainedCalled = 0;
  mixer.fadeOutForPause(0.1, () => {
    drainedCalled++;
  });

  const fadeLevels: number[] = [];
  for (let i = 0; i < 5; i++) {
    const frame = await readOneFrame(mixer);
    fadeLevels.push(frameAvgAbsSample(frame));
  }

  for (let i = 1; i < fadeLevels.length; i++) {
    assert.ok(
      fadeLevels[i] < fadeLevels[i - 1],
      `Expected monotonic fade-out decrease: ${fadeLevels.join(', ')}`,
    );
  }
  assert.equal(drainedCalled, 0);
  const playedMsAtFadeEnd = mixer.getPrimaryPlayedMs();

  // Next PAUSE_DRAIN_FRAMES frames must be pure silence and must NOT advance primary deck position
  for (let i = 0; i < PAUSE_DRAIN_FRAMES; i++) {
    const silence = await readOneFrame(mixer);
    assert.equal(frameAvgAbsSample(silence), 0, 'Drain frame must be pure silence');
  }
  assert.equal(drainedCalled, 1, 'onDrained callback must fire once after drain frames');
  assert.equal(mixer.getPauseState(), 'paused');
  assert.equal(
    mixer.getPrimaryPlayedMs(),
    playedMsAtFadeEnd,
    'Deck playback position must freeze during silence drain',
  );

  // Resume with 0.1s (= 5 frames) fade-in
  mixer.fadeInFromPause(0.1);
  const resumeLevels: number[] = [];
  for (let i = 0; i < 5; i++) {
    const frame = await readOneFrame(mixer);
    resumeLevels.push(frameAvgAbsSample(frame));
  }
  for (let i = 1; i < resumeLevels.length; i++) {
    assert.ok(
      resumeLevels[i] > resumeLevels[i - 1],
      `Expected monotonic fade-in increase: ${resumeLevels.join(', ')}`,
    );
  }

  const afterResume = await readOneFrame(mixer);
  assert.equal(afterResume.readInt16LE(0), 20000);

  mixer.destroy();
});

test('Mid-fade reversal cancels pause fade-out smoothly without firing onDrained', async () => {
  const mixer = new PcmMixerStream(1);
  mixer.setPrimaryDeck({
    stream: createConstantPcmStream(20000, 100),
    durationSec: 10,
    seekOffsetSec: 0,
  });

  await readOneFrame(mixer);

  let drained = false;
  mixer.fadeOutForPause(0.2, () => {
    drained = true;
  });

  // Read halfway through 0.2s fade-out (5 of 10 frames)
  let midSample = 0;
  for (let i = 0; i < 5; i++) {
    const f = await readOneFrame(mixer);
    midSample = f.readInt16LE(PCM_FRAME_BYTES - 4);
  }
  assert.ok(midSample > 5000 && midSample < 15000, `Expected mid-fade amplitude, got ${midSample}`);

  // Immediately resume mid-fade
  mixer.fadeInFromPause(0.2);
  const nextFrame = await readOneFrame(mixer);
  const firstSampleAfterReverse = nextFrame.readInt16LE(0);
  // No sudden jump back to 0 or 20000
  assert.ok(
    Math.abs(firstSampleAfterReverse - midSample) < 1000,
    `Expected continuous reversal from ${midSample}, got ${firstSampleAfterReverse}`,
  );

  for (let i = 0; i < 8; i++) {
    await readOneFrame(mixer);
  }
  const fullFrame = await readOneFrame(mixer);
  assert.equal(fullFrame.readInt16LE(0), 20000);
  assert.equal(drained, false);

  mixer.destroy();
});

test('Equal-power crossfade overlaps Deck A and Deck B, invokes Deck A cleanup, and tracks Deck B position independently', async () => {
  let deckACleaned = 0;
  const mixer = new PcmMixerStream(1);

  mixer.setPrimaryDeck({
    stream: createConstantPcmStream(10000, 100),
    durationSec: 10,
    seekOffsetSec: 0,
    cleanup: () => {
      deckACleaned++;
    },
  });

  // Play 3 frames of Deck A (60ms)
  for (let i = 0; i < 3; i++) {
    const f = await readOneFrame(mixer);
    assert.equal(f.readInt16LE(0), 10000);
  }
  assert.equal(mixer.getPrimaryPlayedMs(), 60);

  // Crossfade over 0.1s (= 5 frames) from Deck A (10000) to Deck B (10000)
  mixer.demotePrimaryToFadeOut(0.1, 'equal_power_out');
  mixer.setPrimaryDeck({
    stream: createConstantPcmStream(10000, 100),
    durationSec: 20,
    seekOffsetSec: 0,
    fadeInSec: 0.1,
    fadeInCurve: 'equal_power_in',
  });
  await new Promise((resolve) => setImmediate(resolve));

  // During equal-power crossfade of two correlated +10000 signals, sum = 10000*(cos+sin) peaks ~14142 at midpoint
  const midFrames: number[] = [];
  for (let i = 0; i < 5; i++) {
    const f = await readOneFrame(mixer);
    midFrames.push(frameAvgAbsSample(f));
  }
  assert.ok(midFrames[2] > 12500, `Expected strong overlap at midpoint, got ${midFrames[2]}`);
  assert.equal(deckACleaned, 1, 'Deck A cleanup must run once fade-out completes');
  assert.equal(mixer.getPrimaryPlayedMs(), 100, 'Deck B position must track independently from 0');

  // After crossfade completes, output is purely Deck B at full 10000
  const afterXfade = await readOneFrame(mixer);
  assert.equal(afterXfade.readInt16LE(0), 10000);

  mixer.destroy();
});

test('Sequential fadeOutPrimaryInPlace fades Deck A to 0, invokes completion once, and fires approachingEnd once', async () => {
  const approachingEvents: Array<{ deckId: number; remainingSec: number }> = [];
  let deckACleaned = 0;

  const mixer = new PcmMixerStream(1, {
    getApproachingEndLeadSec: () => 0.1,
    onPrimaryApproachingEnd: (deckId, remainingSec) => {
      approachingEvents.push({ deckId, remainingSec });
    },
  });

  // Track of duration 0.2s (= 10 frames)
  const deckId = mixer.setPrimaryDeck({
    stream: createConstantPcmStream(16000, 50),
    durationSec: 0.2,
    seekOffsetSec: 0,
    cleanup: () => {
      deckACleaned++;
    },
  });

  // Read 5 frames (0.10s played -> 0.10s remaining -> triggers approachingEnd)
  for (let i = 0; i < 5; i++) {
    await readOneFrame(mixer);
  }
  assert.equal(approachingEvents.length, 1);
  assert.equal(approachingEvents[0].deckId, deckId);

  // Trigger in-place sequential fade-out over 0.06s (= 3 frames)
  let seqDone = 0;
  mixer.fadeOutPrimaryInPlace(0.06, () => {
    seqDone++;
  });

  const outLevels: number[] = [];
  for (let i = 0; i < 3; i++) {
    const f = await readOneFrame(mixer);
    outLevels.push(frameAvgAbsSample(f));
  }
  assert.ok(outLevels[0] > outLevels[1] && outLevels[1] > outLevels[2]);
  assert.equal(seqDone, 1, 'Sequential fade-out completion callback must fire once');
  assert.equal(deckACleaned, 1, 'Deck A must be disposed when sequential fade-out finishes');
  assert.equal(approachingEvents.length, 1, 'Approaching-end must not fire twice');

  mixer.destroy();
});

test('Sequential fadeOutPrimaryInPlace resolves completion and holds open with silence when primary deck hits EOF early', async () => {
  let primaryEndedCount = 0;
  let fadeDoneCount = 0;

  const mixer = new PcmMixerStream(1, {
    onPrimaryEnded: () => {
      primaryEndedCount++;
    },
  });

  // Only 2 frames (40ms) of PCM audio
  mixer.setPrimaryDeck({
    stream: createConstantPcmStream(14000, 2),
    durationSec: 1,
    seekOffsetSec: 0,
  });

  // Consume 1 frame
  const f1 = await readOneFrame(mixer);
  assert.equal(f1.readInt16LE(0), 14000);

  // Start a 0.2s (10-frame) sequential fade-out when only 1 frame remains before EOF
  const started = mixer.fadeOutPrimaryInPlace(0.2, () => {
    fadeDoneCount++;
  });
  assert.equal(started, true);

  // Read the last real frame, then verify subsequent reads yield silence instead of starving or firing onPrimaryEnded
  const f2 = await readOneFrame(mixer);
  assert.ok(frameAvgAbsSample(f2) > 0);

  const silence1 = await readOneFrame(mixer);
  const silence2 = await readOneFrame(mixer);
  assert.equal(fadeDoneCount, 1, 'onComplete must fire once when deck exhausts mid-fade');
  assert.equal(primaryEndedCount, 0, 'onPrimaryEnded must NOT fire for an in-place fading deck');
  assert.equal(frameAvgAbsSample(silence1), 0, 'Hold-open silence frame must be emitted after early EOF');
  assert.equal(frameAvgAbsSample(silence2), 0, 'Hold-open silence must continue until next deck attaches');

  mixer.destroy();
});

test('PcmMixerStream pipes cleanly into low-latency prism.opus.Encoder across crossfade and pause', async () => {
  const mixer = new PcmMixerStream(1);
  const encoder = new prism.opus.Encoder({
    rate: PCM_SAMPLE_RATE,
    channels: PCM_CHANNELS,
    frameSize: PCM_SAMPLES_PER_FRAME,
    readableHighWaterMark: 2,
    writableHighWaterMark: PCM_FRAME_BYTES,
  } as ConstructorParameters<typeof prism.opus.Encoder>[0]);

  mixer.pipe(encoder);
  mixer.setPrimaryDeck({
    stream: createConstantPcmStream(12000, 40),
    durationSec: 10,
    seekOffsetSec: 0,
  });

  const readOpusPacket = (): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      const existing = encoder.read() as Buffer | null;
      if (existing) {
        resolve(existing);
        return;
      }
      const onReadable = () => {
        const pkt = encoder.read() as Buffer | null;
        if (pkt) {
          encoder.off('readable', onReadable);
          encoder.off('error', onErr);
          resolve(pkt);
        }
      };
      const onErr = (err: Error) => {
        encoder.off('readable', onReadable);
        reject(err);
      };
      encoder.on('readable', onReadable);
      encoder.once('error', onErr);
    });

  // Pull 3 Opus packets from Deck A
  for (let i = 0; i < 3; i++) {
    const pkt = await readOpusPacket();
    assert.ok(pkt.length > 0);
  }

  // Trigger crossfade to Deck B mid-stream
  mixer.demotePrimaryToFadeOut(0.06, 'equal_power_out');
  mixer.setPrimaryDeck({
    stream: createConstantPcmStream(8000, 40),
    durationSec: 10,
    seekOffsetSec: 0,
    fadeInSec: 0.06,
    fadeInCurve: 'equal_power_in',
  });

  for (let i = 0; i < 6; i++) {
    const pkt = await readOpusPacket();
    assert.ok(pkt.length > 0);
  }

  // Trigger pause fade-out and ensure drain completes while encoder pulls packets
  let drained = false;
  mixer.fadeOutForPause(0.06, () => {
    drained = true;
  });

  for (let i = 0; i < 12 && !drained; i++) {
    const pkt = await readOpusPacket();
    assert.ok(pkt.length > 0);
  }
  assert.equal(drained, true, 'Opus pipeline should drain pause fade-out cleanly');

  mixer.unpipe(encoder);
  mixer.destroy();
  encoder.destroy();
});
