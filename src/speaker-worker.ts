// The metronome through the computer's speakers. The clock thread sends each
// click ahead of time with the moment it should be heard (epoch milliseconds);
// this thread keeps a small audio stream going and places every click at the
// sample that plays at that moment. So the click keeps time with the MIDI the
// clock thread sends, whatever this thread is doing when it writes audio.
//
// The audio library is loaded here only, on demand: if it can't load or the
// speakers can't be opened, this thread says so and ark-tui falls back to a
// MIDI click.

import { parentPort, workerData } from 'node:worker_threads';
import { mixFrame, type Scheduled } from './clicksound.ts';

export type ToSpeaker =
  /** Add this many milliseconds to every click (negative: earlier). */
  | { type: 'offset'; ms: number }
  | { type: 'close' };

/** From the clock thread. */
export type SpeakerClick = { type: 'click'; at: number; accent: boolean } | { type: 'clear' };

export type FromSpeaker =
  | { type: 'ready'; device: string; sampleRate: number; latencyMs: number }
  | { type: 'unavailable'; message: string }
  | { type: 'closed' };

const main = parentPort!;
const clicks = workerData.clicks as MessagePort;

/** Buffers kept queued ahead of what's playing: enough to ride out a busy moment, little enough to keep latency low. */
const QUEUED = 4;
const FRAME = 256;
const CHANNELS = 2;
/** audify's RtAudioFormat.RTAUDIO_FLOAT32: a const enum, which type stripping can't read. */
const FLOAT32 = 0x10;

let offsetMs = 0;
let close: () => void = () => main.postMessage({ type: 'closed' } satisfies FromSpeaker);

main.on('message', (msg: ToSpeaker) => {
  if (msg.type === 'offset') offsetMs = msg.ms;
  else if (msg.type === 'close') close();
});

try {
  // A CommonJS module: its exports arrive as the default.
  const { RtAudio } = (await import('audify')).default;
  const rt = new RtAudio();
  const deviceId = rt.getDefaultOutputDevice();
  const device = rt.getDevices().find((d) => d.id === deviceId);
  const preferred = device?.preferredSampleRate || 48000;
  let pending: Scheduled[] = [];
  /** The next sample to write, counted from the stream's start. */
  let next = 0;
  /**
   * Epoch ms at which sample 0 is heard: measured from the device's first
   * reports of finished buffers, then kept in step with its clock.
   */
  let zero = 0;
  let sampleRate = preferred;
  let framesDone = 0;
  let latencyMs = 0;
  let closed = false;
  /** Reports in a row far from the timing: a stall (sleep, a busy system) moved the stream, so measure again. */
  let strays = 0;
  /** Buffer reports to measure from before the click is ready. */
  const MEASURE = 8;
  let ready: () => void = () => {};

  const toSample = (at: number) => Math.round(((at + offsetMs - zero) * sampleRate) / 1000);

  const writeFrame = () => {
    const { frame, pending: rest } = mixFrame(next, FRAME, pending, sampleRate);
    pending = rest;
    next += FRAME;
    // Interleaved stereo, 32-bit float.
    const pcm = Buffer.alloc(FRAME * CHANNELS * 4);
    for (let i = 0; i < FRAME; i++) {
      pcm.writeFloatLE(frame[i], i * 8);
      pcm.writeFloatLE(frame[i], i * 8 + 4);
    }
    rt.write(pcm);
  };

  rt.openStream(
    { deviceId, nChannels: CHANNELS, firstChannel: 0 },
    null,
    FLOAT32,
    preferred,
    FRAME,
    'ark-tui click',
    null,
    () => {
      if (closed) return;
      // The device took a buffer: the one it took is heard a buffer and its
      // latency from now. That gives when sample 0 is heard; the first reports
      // set it (the earliest, as a report can only come late), later ones nudge
      // it slowly, so the device's clock and this one don't drift apart.
      framesDone++;
      const took = (framesDone - 1) * FRAME;
      const estimate = performance.timeOrigin + performance.now() + (FRAME * 1000) / sampleRate + latencyMs - (took * 1000) / sampleRate;
      if (framesDone === 1) zero = estimate;
      else if (framesDone <= MEASURE) zero = Math.min(zero, estimate);
      else if (Math.abs(estimate - zero) < 50) {
        strays = 0;
        zero += (estimate - zero) * 0.02;
      } else if (++strays >= MEASURE) {
        strays = 0;
        zero = estimate;
      }
      if (framesDone === MEASURE) ready();
      writeFrame();
    },
  );
  sampleRate = rt.getStreamSampleRate() || preferred;
  latencyMs = (rt.getStreamLatency() * 1000) / sampleRate;

  clicks.on('message', (msg: SpeakerClick) => {
    if (msg.type === 'clear') {
      pending = [];
      return;
    }
    // Already past (it arrived late): play it now rather than not at all, unless it's well past.
    let sample = toSample(msg.at);
    if (sample < next) {
      if (next - sample > sampleRate * 0.05) return;
      sample = next;
    }
    pending.push({ sample, accent: msg.accent });
  });

  ready = () => main.postMessage({ type: 'ready', device: device?.name ?? 'the default output', sampleRate, latencyMs } satisfies FromSpeaker);
  for (let i = 0; i < QUEUED; i++) writeFrame();
  rt.start();

  // Stop and close the stream before the thread goes: a callback into a dying thread crashes the audio library.
  close = () => {
    closed = true;
    try {
      if (rt.isStreamRunning()) rt.stop();
      if (rt.isStreamOpen()) rt.closeStream();
    } catch {
      // closing anyway
    }
    clicks.close();
    main.postMessage({ type: 'closed' } satisfies FromSpeaker);
  };
} catch (e) {
  main.postMessage({ type: 'unavailable', message: (e as Error)?.message ?? String(e) } satisfies FromSpeaker);
}
