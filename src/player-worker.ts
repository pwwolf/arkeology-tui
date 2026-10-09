// The MIDI clock, ported from ark-web. It runs on its own thread so that the
// model streaming, rendering and garbage collection on the main thread cannot
// make a note late.
//
// It owns the MIDI outputs, a timeline of events in beats, and the note-offs
// of notes it has started. Each output is asked for by part of its name
// ("microfreak"); while stopped it rescans, so devices plugged in or out are
// found and reconnected. Time advances against an absolute clock
// (performance.now), so scheduling error never accumulates; the loop sleeps in
// 1 ms slices with Atomics.wait and is woken early when the main thread posts.
//
// While recording, it also times what a keyboard plays: the input thread
// (midi-in-worker.ts) sends each message with the moment it arrived, and this
// thread, which knows where the loop was at that moment, turns it into beats
// since the count-in ended. ark-tui only listens: the keyboard plays the synth
// directly, so nothing sounds twice.
//
// The metronome can also sound through the computer's speakers: those clicks
// go to the speaker thread (speaker-worker.ts) ahead of time, each with the
// moment it should be heard, worked out from the same clock as the MIDI.

import { parentPort, receiveMessageOnPort, workerData } from 'node:worker_threads';
import { Output } from '@julusian/midi';
import { soundsDuringCountIn } from './countin.ts';
import type { RenderEvent } from './render.ts';
import { clicksDue, SPEAKERS } from './schedule.ts';
import type { SpeakerClick } from './speaker-worker.ts';

export type ToWorker =
  | { type: 'outputs'; wants: readonly string[] }
  | { type: 'load'; events: readonly RenderEvent[]; length: number; loop: boolean }
  /**
   * Start at `from` beats into what is loaded (0: the beginning). With
   * `record` (a take's number, echoed on its events), what the keyboard plays
   * is captured from the first time the loop comes round to its start: the
   * beats before that are the count-in.
   */
  | { type: 'play'; bpm: number; from?: number; record?: number }
  | { type: 'stop' }
  | { type: 'bpm'; bpm: number }
  | { type: 'panic' }
  | { type: 'scan' };

export type FromWorker =
  | { type: 'position'; beat: number; playing: boolean }
  | { type: 'ended' }
  /** Every MIDI output on the system, and the port each wanted name is connected to. */
  | { type: 'ports'; ports: string[]; connected: Record<string, string | null> }
  | { type: 'error'; message: string }
  /** While recording: a keyboard message, at `beat` beats since the count-in ended. */
  | { type: 'take'; take: number; data: number[]; beat: number }
  /** While recording: the loop came round again (the count-in ending is the first). */
  | { type: 'pass'; take: number }
  /** Recording stopped, `beat` beats after the count-in ended. */
  | { type: 'take-end'; take: number; beat: number };

/** What the input thread sends: a keyboard message and when it arrived, as epoch milliseconds. */
export interface KeyMessage {
  readonly data: number[];
  readonly at: number;
}

const port = parentPort!;
const wake = new Int32Array(workerData.wake as SharedArrayBuffer);
/** From the input thread. */
const keys = workerData.keys as MessagePort | undefined;
/** To the speaker thread. */
const speaker = workerData.speaker as MessagePort | undefined;
/** Speaker clicks go out this far ahead, so the audio thread has them before they're due. */
const LOOKAHEAD_MS = 150;

interface Out {
  output: Output | null;
  portName: string | null;
}

/** Open outputs by the name part they were asked for. */
const outputs = new Map<string, Out>();
let lastNames = '';

let events: readonly RenderEvent[] = [];
let length = 0;
let loop = false;
let bpm = 120;

let playing = false;
let anchorTime = 0; // performance.now() at the anchor
let anchorAbs = 0; // absolute beats elapsed at the anchor
let lastAbs = 0; // absolute beat processed up to
let pos = 0; // timeline position matching lastAbs
let idx = 0; // next event to dispatch
let lastPositionPost = 0;
/** The speaker clicks in what is loaded, and the absolute beat they've been sent up to. */
let speakerClicks: readonly RenderEvent[] = [];
let clicksSentTo = 0;
let lastScan = 0;

/** While recording: the absolute beat where capture starts (the count-in's end). */
let capture: { startAbs: number; take: number } | null = null;

/** Sounding notes: "output:channel:note" → absolute beat of their note-off. */
const sounding = new Map<string, { off: number; out: string; channel: number; note: number }>();

function post(msg: FromWorker) {
  port.postMessage(msg);
}

function absNow(now = performance.now()): number {
  return anchorAbs + ((now - anchorTime) * bpm) / 60000;
}

// ---------------------------------------------------------------- the speaker click

/** Send the speaker clicks due before the lookahead, each once, with when it should be heard (epoch ms). */
function sendClicks(now: number) {
  if (!speaker || !speakerClicks.length) return;
  const from = Math.max(clicksSentTo, lastAbs);
  const to = absNow(now + LOOKAHEAD_MS);
  if (to <= from) return;
  for (const due of clicksDue(speakerClicks, { lastAbs, pos, length, loop }, from, to, SPEAKERS)) {
    const at = performance.timeOrigin + anchorTime + ((due.abs - anchorAbs) * 60000) / bpm;
    speaker.postMessage({ type: 'click', at, accent: due.accent } satisfies SpeakerClick);
  }
  clicksSentTo = to;
}

/** Drop clicks sent but not yet heard: playback stopped, restarted or changed tempo. */
function clearClicks() {
  if (speaker && speakerClicks.length) speaker.postMessage({ type: 'clear' } satisfies SpeakerClick);
  clicksSentTo = lastAbs;
}

// ---------------------------------------------------------------- the port

/** Give every wanted name the first output whose name contains it, ignoring case. */
function connect(names = Output.getPortNames()) {
  lastNames = names.join('\n');
  for (const [want, out] of outputs) {
    const match = names.findIndex((n) => n.toLowerCase().includes(want.toLowerCase()));
    const name = match >= 0 ? names[match] : null;
    if (out.output && out.portName === name) continue;
    close(out);
    if (match < 0) continue;
    try {
      const o = new Output();
      o.openPort(match);
      out.output = o;
      out.portName = name;
    } catch (e) {
      post({ type: 'error', message: `could not open MIDI port "${name}": ${(e as Error).message}` });
    }
  }
  const connected: Record<string, string | null> = {};
  for (const [want, out] of outputs) connected[want] = out.portName;
  post({ type: 'ports', ports: names, connected });
}

function close(out: Out) {
  try {
    out.output?.destroy();
  } catch {
    // already gone
  }
  out.output = null;
  out.portName = null;
}

function send(want: string, data: readonly number[]) {
  const out = outputs.get(want);
  if (!out?.output) return;
  try {
    out.output.sendMessage([...data]);
  } catch (e) {
    // The device went away mid-song: drop it and let the next scan reconnect.
    const name = out.portName;
    close(out);
    post({ type: 'error', message: `MIDI send to "${name}" failed: ${(e as Error).message}` });
  }
}

// ---------------------------------------------------------------- notes

function noteOn(e: RenderEvent, atAbs: number) {
  const channel = e.data[0] & 0x0f;
  const note = e.data[1];
  const key = `${e.out}:${channel}:${note}`;
  // The same note again before its note-off: end the old one first.
  if (sounding.has(key)) send(e.out, [0x80 | channel, note, 0]);
  send(e.out, e.data);
  sounding.set(key, { off: atAbs + (e.duration ?? 0.25), out: e.out, channel, note });
}

function releaseDue(abs: number) {
  for (const [key, n] of sounding) {
    if (n.off <= abs) {
      send(n.out, [0x80 | n.channel, n.note, 0]);
      sounding.delete(key);
    }
  }
}

function releaseAll() {
  for (const n of sounding.values()) send(n.out, [0x80 | n.channel, n.note, 0]);
  sounding.clear();
}

// ---------------------------------------------------------------- transport

function start(newBpm: number, from = 0, record?: number) {
  // A take still going ends here, keeping what it has.
  if (capture && playing) post({ type: 'take-end', take: capture.take, beat: absNow() - capture.startAbs });
  releaseAll();
  bpm = newBpm;
  // With a speaker click, start a moment from now, so the first click is sent ahead like the rest.
  anchorTime = performance.now() + (speaker && speakerClicks.length ? LOOKAHEAD_MS : 0);
  anchorAbs = 0;
  lastAbs = 0;
  clearClicks();
  pos = Math.max(0, Math.min(from, length));
  // Capture starts where the loop first comes back to its start.
  capture = record === undefined ? null : { startAbs: length - pos || length, take: record };
  idx = lowerBound(pos);
  // Starting part way: the program changes and controllers before that point set up the sound first.
  for (let i = 0; i < idx; i++) if ((events[i].data[0] & 0xf0) !== 0x90) send(events[i].out, events[i].data);
  playing = true;
}

function stop() {
  if (!playing) return;
  if (capture) {
    post({ type: 'take-end', take: capture.take, beat: absNow() - capture.startAbs });
    capture = null;
  }
  playing = false;
  releaseAll();
  clearClicks();
  post({ type: 'position', beat: pos, playing: false });
}

function tick(now: number) {
  const abs = absNow(now);
  // Before the start (it was set a moment ahead): nothing to play yet.
  if (abs < lastAbs) return;
  let delta = abs - lastAbs;
  let windowAbs = lastAbs;

  while (delta > 0) {
    const room = length - pos;
    const step = loop || room > delta ? Math.min(delta, room > 0 ? room : delta) : room;
    const end = pos + step;
    while (idx < events.length && events[idx].beat < end - 1e-9) {
      const e = events[idx++];
      const at = windowAbs + (e.beat - pos);
      // A recording's count-in: the click counts you in, the pattern waits for the downbeat.
      if (!soundsDuringCountIn(e, at, capture?.startAbs)) continue;
      // Speaker clicks went to the speaker thread ahead of time.
      if (e.out === SPEAKERS) continue;
      if ((e.data[0] & 0xf0) === 0x90) noteOn(e, at);
      else send(e.out, e.data);
    }
    pos = end;
    windowAbs += step;
    delta -= step;
    if (pos >= length - 1e-9) {
      if (loop && length > 0) {
        pos = 0;
        idx = 0;
        if (capture) post({ type: 'pass', take: capture.take });
      } else {
        lastAbs = abs;
        releaseDue(abs);
        // Let the last notes ring out before ending.
        if (sounding.size === 0 || abs - windowAbs > 2) {
          stop();
          post({ type: 'ended' });
        }
        return;
      }
    }
    if (step <= 0) break;
  }
  lastAbs = abs;
  releaseDue(abs);

  // About 30 times a second: enough for a smooth metronome on screen.
  if (now - lastPositionPost > 33) {
    lastPositionPost = now;
    post({ type: 'position', beat: pos, playing: true });
  }
}

/** Index of the first event at or after `beat`. */
function lowerBound(beat: number): number {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid].beat < beat - 1e-9) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// ---------------------------------------------------------------- messages

function handle(msg: ToWorker) {
  switch (msg.type) {
    case 'outputs': {
      const wanted = new Set(msg.wants);
      for (const [want, out] of outputs) {
        if (wanted.has(want)) continue;
        close(out);
        outputs.delete(want);
      }
      for (const want of wanted) if (!outputs.has(want)) outputs.set(want, { output: null, portName: null });
      connect();
      break;
    }
    case 'load':
      // A new render while playing (the song was edited) continues from the same position.
      events = msg.events;
      length = msg.length;
      loop = msg.loop;
      // Clicks already sent stay; the next are sent from the new render.
      speakerClicks = events.filter((e) => e.click && e.out === SPEAKERS);
      if (playing && pos > length) pos = loop && length > 0 ? pos % length : length;
      idx = lowerBound(pos);
      break;
    case 'play':
      start(msg.bpm, msg.from, msg.record);
      break;
    case 'stop':
      stop();
      break;
    case 'bpm':
      if (playing) {
        const now = performance.now();
        anchorAbs = absNow(now);
        anchorTime = now;
      }
      bpm = msg.bpm;
      // Clicks sent at the old tempo are at the wrong moments now: send them again.
      if (playing) clearClicks();
      break;
    case 'panic':
      stop();
      releaseAll();
      for (const want of outputs.keys())
        for (let ch = 0; ch < 16; ch++) {
          send(want, [0xb0 | ch, 123, 0]); // all notes off
          send(want, [0xb0 | ch, 64, 0]); // sustain off
        }
      break;
    case 'scan':
      connect();
      break;
  }
}

/** A keyboard message: while recording, when it was played, in beats since the count-in ended. */
function onKey(key: KeyMessage) {
  if (!capture || !playing) return;
  const beat = absNow(key.at - performance.timeOrigin) - capture.startAbs;
  // Played during the count-in, well before the downbeat: not part of the take.
  if (beat < -0.5) return;
  post({ type: 'take', take: capture.take, data: key.data, beat });
}

for (;;) {
  let msg;
  while ((msg = receiveMessageOnPort(port))) handle(msg.message as ToWorker);
  if (keys) while ((msg = receiveMessageOnPort(keys))) onKey(msg.message as KeyMessage);
  const now = performance.now();
  if (playing) {
    tick(now);
    if (playing) sendClicks(now);
  } else if (now - lastScan > 2000) {
    // Find devices plugged in or out while stopped. Skipped during playback
    // so a slow CoreMIDI enumeration can never delay a note.
    lastScan = now;
    const names = Output.getPortNames();
    if (names.join('\n') !== lastNames) connect(names);
  }
  Atomics.store(wake, 0, 0);
  Atomics.wait(wake, 0, 0, playing ? 1 : 20);
}
