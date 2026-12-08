import assert from 'node:assert/strict';
import test from 'node:test';
import { EmptyChannelController } from '../src/audio/emptyChannelController.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('an idle channel with auto-leave disabled reports both the last departure and first return', () => {
  const counts: number[] = [];
  const ctrl = new EmptyChannelController(
    () => ({ timeoutSec: 0, autoResumeOnRejoin: false }),
    {
      isPlaying: () => false,
      onPauseForEmpty: assert.fail,
      onResumeOnRejoin: assert.fail,
      onLeaveTimeout: assert.fail,
      onStateChange: () => counts.push(ctrl.getHumanCount()),
    },
  );
  ctrl.setConnected(true, 2);
  counts.length = 0;
  for (const count of [1, 0, 1, 2]) ctrl.updateHumanCount(count);
  assert.deepEqual(counts, [0, 1]);
  assert.equal(ctrl.getEmptyLeaveAt(), null);
  ctrl.dispose();
});

test('EmptyChannelController pauses when empty, only starts leave timer when empty, and cancels on rejoin', async () => {
  let playing = true;
  let pauseCalls = 0;
  let resumeCalls = 0;
  let leaveCalls = 0;

  const ctrl = new EmptyChannelController(
    () => ({ timeoutSec: 0.25, autoResumeOnRejoin: true }),
    {
      isPlaying: () => playing,
      onPauseForEmpty: () => {
        playing = false;
        pauseCalls++;
      },
      onResumeOnRejoin: () => {
        playing = true;
        resumeCalls++;
      },
      onLeaveTimeout: () => {
        leaveCalls++;
      },
      onStateChange: () => undefined,
    },
  );

  // Connected with 2 humans -> NO leave timer should start
  ctrl.setConnected(true, 2);
  assert.equal(ctrl.getEmptyLeaveAt(), null);
  await delay(300);
  assert.equal(leaveCalls, 0, 'Must never count down leave timer while humans are present');

  // Humans drop to 0 -> immediately pauses & starts leave countdown
  ctrl.updateHumanCount(0);
  assert.equal(pauseCalls, 1);
  assert.equal(playing, false);
  assert.equal(ctrl.isPausedByEmptyChannel(), true);
  assert.ok(ctrl.getEmptyLeaveAt() !== null);

  // Human rejoins after 100ms (before 250ms timeout) -> timer cancelled & playback resumed
  await delay(100);
  ctrl.updateHumanCount(1);
  assert.equal(ctrl.getEmptyLeaveAt(), null);
  assert.equal(ctrl.isPausedByEmptyChannel(), false);
  assert.equal(resumeCalls, 1);
  assert.equal(playing, true);

  await delay(250);
  assert.equal(leaveCalls, 0, 'Leave callback must not fire after human rejoined');

  // Empty again and stays empty past timeout -> fires leave callback
  ctrl.updateHumanCount(0);
  assert.equal(pauseCalls, 2);
  await delay(320);
  assert.equal(leaveCalls, 1, 'Leave callback must fire once empty timeout elapses');

  ctrl.dispose();
});
