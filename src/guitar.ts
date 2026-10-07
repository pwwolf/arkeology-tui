// Strummed acoustic guitar: chords as a guitarist plays them, and strums as
// a hand makes them. The musical choices (chords, rhythm, feel) come in; every
// string's note comes out, with its timing and velocity.
//
// What makes it sound like a guitar rather than a keyboard:
// - real shapes: C is x32010 (C3 E3 G3 C4 E4), not a close piano triad;
// - a strum is a sweep: a downstroke sounds the strings low to high a few
//   milliseconds apart, an upstroke catches the top strings high to low;
// - accents on the beat, lighter upstrokes, muted "chk" ghost strokes;
// - a string rings until it is struck again or the chord changes;
// - small timing and velocity variations, the same every time.
//
// Strings are numbered 0 (low E) to 5 (high E) in standard tuning.

import { Effect } from 'effect';
import { type Note, parseChord, SongError } from './song.ts';

const fail = (message: string) => Effect.fail(new SongError({ message }));

/** Standard tuning, low to high: E2 A2 D3 G3 B3 E4. */
export const TUNING: readonly number[] = [40, 45, 50, 55, 59, 64];

/** A shape: a fret per string, or null for a string not played. */
export type Shape = readonly (number | null)[];

/** "x32010" */
export function shapeName(shape: Shape): string {
  return shape.map((f) => (f === null ? 'x' : f > 9 ? `(${f})` : String(f))).join('');
}

/** The open-position shapes guitarists reach for first, by chord symbol (no capo). */
const CLASSIC: Readonly<Record<string, string>> = {
  C: 'x32010', A: 'x02220', G: '320003', E: '022100', D: 'xx0232', F: '133211',
  Am: 'x02210', Em: '022000', Dm: 'xx0231', Bm: 'x24432',
  C7: 'x32310', A7: 'x02020', G7: '320001', E7: '020100', D7: 'xx0212', B7: 'x21202',
  Cmaj7: 'x32000', Amaj7: 'x02120', Gmaj7: '320002', Dmaj7: 'xx0222', Fmaj7: 'xx3210',
  Am7: 'x02010', Em7: '022030', Dm7: 'xx0211',
  Asus2: 'x02200', Asus4: 'x02230', Dsus2: 'xx0230', Dsus4: 'xx0233', Esus4: '022200',
  Cadd9: 'x32030',
};
const parseShape = (text: string): Shape => [...text].map((c) => (c === 'x' ? null : Number(c)));

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

/** The pitches a shape sounds, low string first. */
export function shapePitches(shape: Shape, capo = 0): number[] {
  return shape.flatMap((f, s) => (f === null ? [] : [TUNING[s] + capo + f]));
}

interface Candidate {
  readonly shape: Shape;
  readonly score: number;
}

/**
 * The shape a guitarist would play for a chord: strings from a bass string up
 * to the high E all sounding (so a strum hits nothing muted in between), the
 * bass on the root (or the slash note), every essential chord tone present,
 * within four frets and four fingers (a barre is one). Classic open shapes
 * win; otherwise low positions near the previous chord, using more strings.
 */
export const chordShape = (symbol: string, previous?: Shape, capo = 0) =>
  Effect.gen(function* () {
    const chord = yield* parseChord(symbol);
    const tones = new Set(chord.intervals.map((i) => (chord.root + i) % 12));
    const bass = chord.bass ?? chord.root;
    if (chord.bass !== undefined) tones.add(chord.bass);
    // The fifth may be left out; everything else defines the chord.
    const essential = [...new Set(chord.intervals.filter((i) => i % 12 !== 7).map((i) => (chord.root + i) % 12))];
    if (chord.bass !== undefined) essential.push(chord.bass);
    const classic = capo === 0 ? CLASSIC[symbol.trim()] : undefined;
    const prevCentre = previous ? centre(previous) : undefined;

    let best: Candidate | undefined;
    for (let position = 0; position <= 12; position++) {
      for (let low = 0; low <= 2; low++) {
        // Choices per string from `low` up: open, or a fret in this position's 4-fret window.
        const options = TUNING.map((open, s) => {
          if (s < low) return [null];
          const frets: number[] = [];
          for (let f = 0; f <= position + 3; f++) {
            if (f !== 0 && f < Math.max(1, position)) continue;
            if (tones.has((open + capo + f) % 12)) frets.push(f);
          }
          return frets;
        });
        for (const shape of product(options)) {
          if ((TUNING[low] + capo + shape[low]!) % 12 !== bass) continue;
          const pitches = shapePitches(shape, capo);
          const classes = new Set(pitches.map((p) => p % 12));
          if (!essential.every((t) => classes.has(t))) continue;
          const fretted = shape.filter((f): f is number => f !== null && f > 0);
          const lowest = fretted.length ? Math.min(...fretted) : 0;
          const span = fretted.length ? Math.max(...fretted) - lowest : 0;
          if (span > 3) continue;
          // Open strings with high frets don't happen in a real hand.
          if (shape.some((f) => f === 0) && lowest > 4) continue;
          const atLowest = fretted.filter((f) => f === lowest).length;
          const fingers = fretted.length - (atLowest > 1 ? atLowest - 1 : 0);
          if (fingers > 4) continue;
          // A barre lies across every string between its ends: none of those can be open.
          if (atLowest > 1) {
            const first = shape.findIndex((f) => f === lowest);
            const last = shape.findLastIndex((f) => f === lowest);
            if (shape.slice(first, last + 1).some((f) => f === 0)) continue;
          }
          const fifth = chord.intervals.some((i) => i % 12 === 7) && !classes.has((chord.root + 7) % 12);
          // One MIDI channel can't sound the same pitch on two strings.
          const unisons = pitches.length - new Set(pitches).size;
          const name = shapeName(shape);
          const score =
            (classic === name ? -20 : 0) +
            unisons * 3 +
            // Stretches get hard fast: a four-fret reach costs much more than three.
            span * span * 0.35 +
            (fifth ? 1 : 0) +
            lowest * 0.4 +
            fingers * 0.3 -
            pitches.length * 0.8 +
            (prevCentre === undefined ? 0 : Math.abs(centre(shape) - prevCentre) * 0.5);
          if (!best || score < best.score) best = { shape, score };
        }
      }
    }
    if (!best) return yield* fail(`no playable guitar shape for ${symbol}${capo ? ` with a capo at ${capo}` : ''}`);
    return best.shape;
  });

const centre = (shape: Shape) => {
  const frets = shape.filter((f): f is number => f !== null);
  return frets.reduce((a, b) => a + b, 0) / Math.max(1, frets.length);
};

function* product(options: readonly (readonly (number | null)[])[]): Generator<(number | null)[]> {
  const pick: (number | null)[] = [];
  function* go(i: number): Generator<(number | null)[]> {
    if (i === options.length) {
      yield [...pick];
      return;
    }
    for (const o of options[i]) {
      pick[i] = o;
      yield* go(i + 1);
    }
  }
  yield* go(0);
}

// ---------------------------------------------------------------- strumming

/** Rhythms by name; each is a bar of 8ths unless noted. */
export const STRUM_PATTERNS: Readonly<Record<string, { readonly steps: string; readonly stepBeats: number; readonly about: string }>> = {
  folk: { steps: 'D.DU.UDU', stepBeats: 0.5, about: 'down, down-up, up-down-up: the campfire classic' },
  'folk-ghost': { steps: 'D.DUxUDU', stepBeats: 0.5, about: 'folk with a muted ghost strum on 3' },
  driving: { steps: 'DDDDDDDD', stepBeats: 0.5, about: 'straight 8th downstrokes' },
  ballad: { steps: 'D...D.DU', stepBeats: 0.5, about: 'sparse and open' },
  pop: { steps: 'D.D.UDU.', stepBeats: 0.5, about: 'a light, bouncing pop strum' },
  reggae: { steps: '..u...u.', stepBeats: 0.5, about: 'short chopped upstrokes on 2 and 4' },
  waltz: { steps: 'D.DUDU', stepBeats: 0.5, about: 'for 3/4' },
  'sixteenths': { steps: 'D.DUxUDUD.DUxUDU', stepBeats: 0.25, about: 'busy 16th strumming with ghosts' },
};

export type Strength = 'soft' | 'medium' | 'hard';

/** How long a downstroke takes to cross the strings, and how hard it lands. */
const FEEL: Readonly<Record<Strength, { readonly sweepMs: number; readonly velocity: number }>> = {
  soft: { sweepMs: 45, velocity: 62 },
  medium: { sweepMs: 30, velocity: 80 },
  hard: { sweepMs: 18, velocity: 100 },
};

export interface StrumInput {
  /** Chords end to end from beat 0, as with the chords input. */
  readonly chords: readonly { readonly symbol: string; readonly beats: number }[];
  /** A pattern name from STRUM_PATTERNS, or steps: D down, U up, d/u choked (short), x muted ghost, . rest. */
  readonly pattern?: string | undefined;
  /** Beats per step for a pattern given as steps (default 0.5, an 8th). */
  readonly stepBeats?: number | undefined;
  readonly strength?: Strength | undefined;
  readonly capo?: number | undefined;
  /** How many of the top strings an upstroke catches (default 4). */
  readonly upStrings?: number | undefined;
  /** 0 for machine-tight, 1 (default) for a player's small variations. */
  readonly humanize?: number | undefined;
}

export interface Strummed {
  readonly notes: Note[];
  /** The shape played for each chord, in order: "C x32010". */
  readonly shapes: string[];
}

/** A small repeatable pseudo-random sequence, so the same strum comes out the same every time. */
function random(seed: number) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return ((x >>> 0) / 0xffffffff) * 2 - 1;
  };
}

export const strum = (input: StrumInput, bpm: number) =>
  Effect.gen(function* () {
    if (!input.chords.length) return yield* fail('give the chords to strum');
    const named = input.pattern ? STRUM_PATTERNS[input.pattern] : STRUM_PATTERNS.folk;
    const steps = named ? named.steps : input.pattern!.replace(/[\s|]/g, '');
    const stepBeats = named && !input.stepBeats ? named.stepBeats : (input.stepBeats ?? 0.5);
    for (const c of steps) {
      if (!'DUdux.-'.includes(c)) {
        return yield* fail(`"${c}" is not a strum step; use D (down), U (up), d/u (short), x (muted) or . (rest), or a pattern: ${Object.keys(STRUM_PATTERNS).join(', ')}`);
      }
    }
    const feel = FEEL[input.strength ?? 'medium'];
    const capo = input.capo ?? 0;
    const upStrings = Math.max(2, Math.min(6, input.upStrings ?? 4));
    const humanize = Math.max(0, input.humanize ?? 1);
    const beatsPerMs = bpm / 60000;
    const rand = random(steps.length * 7919 + input.chords.length * 104729 + Math.round(bpm));

    // The chords' shapes, each near the one before, and when each starts and ends.
    const spans: { shape: Shape; start: number; end: number }[] = [];
    let at = 0;
    let previous: Shape | undefined;
    for (const c of input.chords) {
      const shape = yield* chordShape(c.symbol, previous, capo);
      spans.push({ shape, start: at, end: at + c.beats });
      previous = shape;
      at += c.beats;
    }
    const total = at;

    /** A sounding string: its note, until struck again, muted, or the chord changes. */
    const ringing = new Map<number, Note & { end: number }>();
    const notes: (Note & { end: number })[] = [];
    const stop = (string: number, t: number) => {
      const n = ringing.get(string);
      if (n && n.end > t) n.end = t;
      ringing.delete(string);
    };

    for (let i = 0, t = 0; t < total - 1e-9; i++, t = i * stepBeats) {
      const step = steps[i % steps.length];
      if (step === '.' || step === '-') continue;
      const span = spans.find((s) => t >= s.start - 1e-9 && t < s.end - 1e-9)!;
      // A new chord: the fretting hand moves, and what was ringing stops.
      for (const [string, n] of ringing) if (n.end > span.start && n.start < span.start) stop(string, span.start);
      const played = span.shape.flatMap((f, s) => (f === null ? [] : [s]));
      const down = step === 'D' || step === 'd' || step === 'x';
      const strings = down ? played : played.filter((s) => s >= 6 - upStrings).reverse();
      // Accents: the downbeat of a bar strongest, then other beats; upstrokes lighter.
      const onBeat = Math.abs(t - Math.round(t)) < 1e-9;
      const onBar = onBeat && Math.round(t) % 4 === 0;
      const accent = onBar ? 14 : onBeat ? 6 : 0;
      const base = step === 'x' ? 34 : (feel.velocity + accent) * (down ? 1 : 0.78);
      const sweep = (feel.sweepMs * (down ? 1 : 0.8) * (step === 'x' ? 0.6 : 1)) * beatsPerMs;
      const shift = rand() * humanize * 6 * beatsPerMs;
      strings.forEach((s, k) => {
        const start = Math.max(0, t + shift + (strings.length > 1 ? (sweep * k) / (strings.length - 1) : 0));
        stop(s, start);
        const velocity = Math.round(Math.max(1, Math.min(127, base - k * 2 + rand() * humanize * 5)));
        const pitch = TUNING[s] + capo + span.shape[s]!;
        const short = step === 'd' || step === 'u' ? 0.2 : step === 'x' ? 0.06 : undefined;
        const note = { pitch, start, duration: 0, velocity, end: short === undefined ? span.end : Math.min(span.end, start + short) };
        notes.push(note);
        if (short === undefined) ringing.set(s, note);
      });
    }
    const out: Note[] = notes
      .map((n) => ({ pitch: n.pitch, start: round(n.start), duration: round(Math.max(0.02, n.end - n.start)), velocity: n.velocity }))
      .filter((n) => n.start < total);
    return { notes: out.sort((a, b) => a.start - b.start || a.pitch - b.pitch), shapes: spans.map((s, i) => `${input.chords[i].symbol} ${shapeName(s.shape)}`) } satisfies Strummed;
  });

const round = (x: number) => Math.round(x * 10000) / 10000;

/** "C4" style name of a string's pitch at a fret, for describing shapes. */
export function stringNote(string: number, fret: number, capo = 0): string {
  const p = TUNING[string] + capo + fret;
  return `${NOTE_NAMES[p % 12]}${Math.floor(p / 12) - 1}`;
}
