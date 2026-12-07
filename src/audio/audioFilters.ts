import { spawn } from 'node:child_process';
import type { LoudnessInfo } from '../types/music.js';

export const MIN_TARGET_LUFS = -24;
export const MAX_TARGET_LUFS = -5;
export const DEFAULT_TARGET_LUFS = -14;

export function clampTargetLufs(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_TARGET_LUFS;
  return Math.max(MIN_TARGET_LUFS, Math.min(MAX_TARGET_LUFS, Math.round(value * 10) / 10));
}

/**
 * Builds the FFmpeg `-af` filter string for EBU R128 loudness normalization.
 * Uses two-pass linear loudnorm when pre-measured loudness metadata is available,
 * and gracefully falls back to single-pass loudnorm otherwise.
 */
export function buildNormalizationFilter(options: {
  enabled: boolean;
  targetLufs: number;
  loudness?: LoudnessInfo | null;
}): string | null {
  if (!options.enabled) return null;

  const targetI = clampTargetLufs(options.targetLufs);
  const targetTp = -1.5;
  const targetLra = 11;

  const m = options.loudness;
  const hasValidMeasurement =
    m &&
    Number.isFinite(m.inputI) &&
    Number.isFinite(m.inputTp) &&
    Number.isFinite(m.inputLra) &&
    Number.isFinite(m.inputThresh) &&
    Number.isFinite(m.targetOffset) &&
    m.inputI > -70 &&
    m.inputI < 5;

  if (hasValidMeasurement && m) {
    return [
      `loudnorm=I=${targetI}`,
      `TP=${targetTp}`,
      `LRA=${targetLra}`,
      `measured_I=${m.inputI}`,
      `measured_TP=${m.inputTp}`,
      `measured_LRA=${m.inputLra}`,
      `measured_thresh=${m.inputThresh}`,
      `offset=${m.targetOffset}`,
      'linear=true',
      'print_format=none',
    ].join(':');
  }

  return `loudnorm=I=${targetI}:TP=${targetTp}:LRA=${targetLra}`;
}

/**
 * Parses the JSON block emitted by FFmpeg `loudnorm=print_format=json` on stderr.
 */
export function parseLoudnormStderr(stderr: string): LoudnessInfo | null {
  const start = stderr.lastIndexOf('{');
  const end = stderr.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;

  try {
    const raw = JSON.parse(stderr.slice(start, end + 1)) as Record<string, string | number>;
    const inputI = Number(raw.input_i);
    const inputTp = Number(raw.input_tp);
    const inputLra = Number(raw.input_lra);
    const inputThresh = Number(raw.input_thresh);
    const targetOffset = Number(raw.target_offset);

    if (
      !Number.isFinite(inputI) ||
      !Number.isFinite(inputTp) ||
      !Number.isFinite(inputLra) ||
      !Number.isFinite(inputThresh) ||
      !Number.isFinite(targetOffset)
    ) {
      return null;
    }

    return { inputI, inputTp, inputLra, inputThresh, targetOffset };
  } catch {
    return null;
  }
}

/**
 * Runs a fast offline loudness analysis pass on a cached audio file using FFmpeg.
 */
export function measureFileLoudness(
  ffmpegBin: string,
  filePath: string,
  targetLufs: number = DEFAULT_TARGET_LUFS,
): Promise<LoudnessInfo | null> {
  return new Promise((resolve) => {
    const targetI = clampTargetLufs(targetLufs);
    const args = [
      '-hide_banner',
      '-nostats',
      '-i',
      filePath,
      '-af',
      `loudnorm=I=${targetI}:TP=-1.5:LRA=11:print_format=json`,
      '-f',
      'null',
      '-',
    ];

    const proc = spawn(ffmpegBin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      resolve(null);
    }, 90_000);

    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 65536) {
        stderr = stderr.slice(-32768);
      }
    });

    proc.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });

    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        resolve(null);
        return;
      }
      resolve(parseLoudnormStderr(stderr));
    });
  });
}
