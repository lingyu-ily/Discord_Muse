import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildNormalizationFilter,
  clampTargetLufs,
  parseLoudnormStderr,
} from '../src/audio/audioFilters.js';

test('returns null filter when volume normalization is disabled', () => {
  const filter = buildNormalizationFilter({ enabled: false, targetLufs: -14 });
  assert.equal(filter, null);
});

test('builds single-pass loudnorm filter when no measured loudness is available', () => {
  const filter = buildNormalizationFilter({ enabled: true, targetLufs: -14, loudness: null });
  assert.equal(filter, 'loudnorm=I=-14:TP=-1.5:LRA=11');
});

test('builds two-pass linear loudnorm filter when EBU R128 loudness is measured', () => {
  const filter = buildNormalizationFilter({
    enabled: true,
    targetLufs: -16,
    loudness: {
      inputI: -9.5,
      inputTp: -0.3,
      inputLra: 7.2,
      inputThresh: -19.8,
      targetOffset: -0.4,
    },
  });
  assert.ok(filter);
  assert.match(filter, /^loudnorm=I=-16:TP=-1\.5:LRA=11:measured_I=-9\.5/);
  assert.match(filter, /linear=true:print_format=none$/);
});

test('clamps LUFS within safe bounds (-24 to -5)', () => {
  assert.equal(clampTargetLufs(-40), -24);
  assert.equal(clampTargetLufs(3), -5);
  assert.equal(clampTargetLufs(-13.5), -13.5);
});

test('parses FFmpeg loudnorm JSON output from stderr', () => {
  const sampleStderr = `
[Parsed_loudnorm_0 @ 0x1234]
{
  "input_i" : "-11.42",
  "input_tp" : "-0.85",
  "input_lra" : "6.30",
  "input_thresh" : "-21.70",
  "target_offset" : "0.12"
}
`;
  const parsed = parseLoudnormStderr(sampleStderr);
  assert.deepEqual(parsed, {
    inputI: -11.42,
    inputTp: -0.85,
    inputLra: 6.3,
    inputThresh: -21.7,
    targetOffset: 0.12,
  });
});
