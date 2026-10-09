// A take: what a player plays into a looping pattern, turned into notes.
// Pure: the clock thread timestamps each incoming message in beats since the
// capture started; this decides what each note is.
//
// Real keyboards: note-on with velocity 0 is a note-off; the sustain pedal
// (CC 64) keeps released notes sounding until it lifts; a note held across the
// loop's end keeps its whole length; a downbeat hit a little early belongs to
// the downbeat.

import type { Note } from './song.ts';

export interface TakeOptions {
  /** The pattern's length in beats: positions wrap at it. */
  readonly length: number;
  /** Notes this close before a downbeat (the capture start or a loop's start) land on it. Default 1/16 beat. */
  readonly grace?: number;
  /** Snap starts to this many beats (0.25 for 16ths); off by default. */
  readonly quantize?: number | undefined;
}

interface Held {
  readonly start: number;
  readonly velocity: number;
  /** Released while the pedal was down: it ends when the pedal lifts. */
  released?: number;
}

const round = (x: number) => Math.round(x * 10000) / 10000;

export class Take {
  readonly #length: number;
  readonly #grace: number;
  readonly #quantize: number | undefined;
  /** Sounding notes by pitch. */
  readonly #held = new Map<number, Held>();
  #pedal = false;
  #done: Note[] = [];

  constructor(options: TakeOptions) {
    this.#length = options.length;
    this.#grace = options.grace ?? 1 / 16;
    this.#quantize = options.quantize;
  }

  /** A MIDI message, at `beat` beats since the capture started (slightly negative: just before it). */
  add(data: readonly number[], beat: number): void {
    const status = data[0] & 0xf0;
    const [, a = 0, b = 0] = data;
    if (status === 0x90 && b > 0) {
      // The same key again while it still sounds (pedal down): the old note ends here.
      this.#end(a, beat);
      this.#held.set(a, { start: beat, velocity: b });
    } else if (status === 0x80 || status === 0x90) {
      const held = this.#held.get(a);
      if (!held) return;
      if (this.#pedal) held.released = beat;
      else this.#end(a, beat);
    } else if (status === 0xb0 && a === 64) {
      this.#pedal = b >= 64;
      if (!this.#pedal) for (const [pitch, held] of this.#held) if (held.released !== undefined) this.#end(pitch, beat);
    }
  }

  /** Notes finished since the last collect, to save with this pass. */
  collect(): Note[] {
    const done = this.#done;
    this.#done = [];
    return done;
  }

  /** Recording stopped at `beat`: everything still sounding ends there. Returns what's left to save. */
  finish(beat: number): Note[] {
    for (const pitch of [...this.#held.keys()]) this.#end(pitch, beat);
    return this.collect();
  }

  #end(pitch: number, beat: number) {
    const held = this.#held.get(pitch);
    if (!held) return;
    this.#held.delete(pitch);
    this.#done.push(this.#note(pitch, held.start, Math.max(beat, held.start), held.velocity));
  }

  /** Where in the pattern a note goes, and how long it is (never longer than the pattern). */
  #note(pitch: number, start: number, end: number, velocity: number): Note {
    const L = this.#length;
    let at = ((start % L) + L) % L;
    // Just before a downbeat: it was meant for the downbeat.
    if (start > -this.#grace && start < 0) at = 0;
    if (L - at < this.#grace) at = 0;
    const q = this.#quantize;
    if (q) at = Math.round(at / q) * q % L;
    const minimum = q ?? 1 / 32;
    const duration = Math.min(L - 1e-6, Math.max(minimum, end - start));
    return { pitch, start: round(at), duration: round(duration), velocity };
  }
}

/** Overdub: the take's notes added to what the pattern has, without exact duplicates. */
export function overdub(existing: readonly Note[], played: readonly Note[]): Note[] {
  const key = (n: Note) => `${n.pitch}:${n.start}`;
  const seen = new Set(existing.map(key));
  return [...existing, ...played.filter((n) => !seen.has(key(n)))].sort((a, b) => a.start - b.start || a.pitch - b.pitch);
}

export interface ClickPatch {
  when?: 'record' | 'always' | 'off';
  to?: 'speakers' | 'midi';
  channel?: number;
  /** Part of a MIDI output's name; "" for the played track's output. */
  port?: string;
  /** Milliseconds to move the speaker click (negative: earlier). */
  offset?: number;
}

/**
 * What "/click" was asked: "off", "record" or "always"; "speakers" or "midi";
 * "offset -10" (ms); a channel (1-16) or an output by part of its name, or
 * "track" for the played track's, which mean MIDI.
 */
export function parseClickArgs(arg: string): ClickPatch {
  const out: ClickPatch = {};
  const rest: string[] = [];
  const words = arg.split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const lower = w.toLowerCase();
    if (lower === 'off' || lower === 'record' || lower === 'always') out.when = lower;
    else if (lower === 'on') out.when = 'record';
    else if (lower === 'speakers' || lower === 'speaker' || lower === 'midi') out.to = lower === 'midi' ? 'midi' : 'speakers';
    else if (lower === 'offset' && /^[+-]?\d+(\.\d+)?(ms)?$/i.test(words[i + 1] ?? '')) out.offset = Math.max(-500, Math.min(500, parseFloat(words[++i])));
    else if (/^\d+$/.test(w) && Number(w) >= 1 && Number(w) <= 16) {
      out.channel = Number(w);
      out.to = 'midi';
    } else if (lower === 'track' || lower === 'default') {
      out.port = '';
      out.to = 'midi';
    } else rest.push(w);
  }
  if (rest.length) {
    out.port = rest.join(' ');
    out.to = 'midi';
  }
  return out;
}

/** A click setting, for the user. */
export function describeClick(click: { when: 'record' | 'always' | 'off'; to?: 'speakers' | 'midi'; channel: number; port?: string; offset?: number }): string {
  if (click.when === 'off') return 'Click off.';
  const when = click.when === 'always' ? 'always on' : 'on while recording';
  if ((click.to ?? 'speakers') === 'speakers') {
    const offset = click.offset ? `, ${Math.abs(click.offset)} ms ${click.offset < 0 ? 'earlier' : 'later'}` : '';
    return `Click ${when}, through the computer's speakers${offset}.`;
  }
  return `Click ${when}: a rim on channel ${click.channel} of ${click.port ? `the output matching "${click.port}"` : "the played track's output"}.`;
}

export interface RecordArgs {
  /** A pattern to record into, by id or name; absent with `fresh`. */
  readonly ref?: string;
  /** "/record new": record into a new, empty pattern. */
  readonly fresh: boolean;
  readonly bars?: number;
  readonly track?: number;
  readonly name?: string;
  /** Snap starts to this many beats (q16 → 0.25). */
  readonly quantize?: number;
}

/**
 * What "/record" was asked: "p3", "p3 q16", "new", "new 2 bars track 3",
 * 'new track 3 "riff" q8'. Words that aren't a length, track or grid name the
 * pattern (quotes optional).
 */
export function parseRecordArgs(arg: string): RecordArgs {
  const words = arg.match(/"[^"]*"|\S+/g) ?? [];
  const rest: string[] = [];
  let fresh = false;
  let bars: number | undefined;
  let track: number | undefined;
  let quantize: number | undefined;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const next = words[i + 1];
    if (i === 0 && /^new$/i.test(w)) fresh = true;
    else if (/^q(4|8|16|32)$/i.test(w)) quantize = 4 / Number(w.slice(1));
    else if (/^track$/i.test(w) && next && /^\d+$/.test(next)) {
      track = Number(next);
      i++;
    } else if (/^\d+$/.test(w) && next && /^bars?$/i.test(next)) {
      bars = Number(w);
      i++;
    } else if (/^\d+bars?$/i.test(w)) bars = Number(w.replace(/\D/g, ''));
    else rest.push(w.replace(/^"|"$/g, ''));
  }
  const text = rest.join(' ').trim();
  const out = { fresh, ...(bars ? { bars } : {}), ...(track ? { track } : {}), ...(quantize ? { quantize } : {}) };
  return fresh ? { ...out, ...(text ? { name: text } : {}) } : { ...out, ...(text ? { ref: text } : {}) };
}
