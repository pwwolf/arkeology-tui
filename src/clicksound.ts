// The metronome's sound and its placement in an audio stream, sample by
// sample. No imports: the speaker thread loads it next to the audio library.
//
// A click is a short sine with a fast decay: higher and louder on a bar's
// downbeat. It is placed at the sample matching the moment it should be heard,
// so its timing doesn't depend on when the code that writes audio runs.

const cache = new Map<string, Float32Array>();

/** The click's samples at `sampleRate`: about 30 ms long. */
export function clickWave(accent: boolean, sampleRate: number): Float32Array {
  const key = `${accent}:${sampleRate}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const length = Math.round(sampleRate * 0.03);
  const frequency = accent ? 1760 : 1175;
  const amplitude = accent ? 0.6 : 0.38;
  const wave = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    // A 1 ms attack against clicks of its own, then an exponential decay.
    const attack = Math.min(1, i / (sampleRate * 0.001));
    wave[i] = amplitude * attack * Math.exp(-t * 140) * Math.sin(2 * Math.PI * frequency * t);
  }
  cache.set(key, wave);
  return wave;
}

export interface Scheduled {
  /** The sample (from the stream's start) the click begins at. */
  readonly sample: number;
  readonly accent: boolean;
}

/**
 * One frame of audio, `length` samples from sample `start`, with every click
 * that sounds in it (also one that began in an earlier frame). Returns the
 * mono samples and the clicks still to finish, for the next frame.
 */
export function mixFrame(start: number, length: number, clicks: readonly Scheduled[], sampleRate: number): { frame: Float32Array; pending: Scheduled[] } {
  const frame = new Float32Array(length);
  const pending: Scheduled[] = [];
  for (const c of clicks) {
    const wave = clickWave(c.accent, sampleRate);
    const end = c.sample + wave.length;
    if (c.sample >= start + length) {
      pending.push(c);
      continue;
    }
    if (end <= start) continue;
    for (let i = Math.max(start, c.sample); i < Math.min(end, start + length); i++) frame[i - start] += wave[i - c.sample];
    if (end > start + length) pending.push(c);
  }
  return { frame, pending };
}
