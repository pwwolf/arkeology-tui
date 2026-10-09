// The song: tracks that play a sound, patterns of notes, and clips that place
// patterns on tracks at bars. It is plain JSON, kept in a durable document of
// the conversation that made it, so it rewinds and forks with the transcript.
//
// Time inside a pattern is in beats (quarter notes) from 0. Bars in the
// arrangement count from 1, as musicians say them. Middle C is C4 (MIDI 60).
//
// Everything here is pure. Edits take a mutable working copy of the song and
// fail with a SongError whose message is written for the model to act on.

import { Data, Effect, Schema } from 'effect';
import type { DeepMutable } from 'effect/Types';
import { DRUM_CHANNEL, drumName, drumNote, soundName } from './gm.ts';

// ---------------------------------------------------------------- schema

const between = (minimum: number, maximum: number) => Schema.isBetween({ minimum, maximum });

export const Midi7 = Schema.Int.check(between(0, 127));
export const Channel = Schema.Int.check(between(1, 16));
export const Beats = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
export const Length = Schema.Finite.check(Schema.isGreaterThan(0));
export const Bar = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

export const Note = Schema.Struct({
  pitch: Midi7,
  start: Beats,
  duration: Length,
  velocity: Schema.Int.check(between(1, 127)),
});

export const Pattern = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  lengthBeats: Length,
  notes: Schema.Array(Note),
  /** The track this pattern is written for; placing it without a track uses this one. */
  track: Schema.optional(Bar),
});

/**
 * A controller (CC) changing over time, sent on its track's channel. Points
 * are timed in beats from the start of their clip, so the automation moves
 * with the clip; between points the value goes in a straight line, and after
 * the last it stays.
 */
export const Lane = Schema.Struct({
  /** 0-119: 120 and above are MIDI channel-mode messages. */
  cc: Schema.Int.check(between(0, 119)),
  /** What the CC drives, e.g. "resonance", for people and the model. */
  label: Schema.optional(Schema.String),
  points: Schema.Array(Schema.Struct({ beat: Beats, value: Midi7 })),
});

export const Clip = Schema.Struct({
  pattern: Schema.String,
  bar: Bar,
  /** Length in bars; longer than the pattern loops it. */
  bars: Bar,
  /** Controller changes during this placement of the pattern, not the pattern itself. */
  automation: Schema.optional(Schema.Array(Lane)),
});

export const Track = Schema.Struct({
  /** Tracks are numbered from 1 and addressed by number. */
  number: Bar,
  name: Schema.String,
  /**
   * The program change sent when playback starts: a General MIDI sound (or kit
   * on the drum channel). Absent: none is sent, and the device keeps its own
   * sound, as a hardware synth or one that loads patches on program change should.
   */
  program: Schema.optional(Midi7),
  channel: Channel,
  /** Part of the name of the MIDI output this track plays to; the studio's default output when absent. */
  port: Schema.optional(Schema.String),
  clips: Schema.Array(Clip),
});

export const Song = Schema.Struct({
  name: Schema.String,
  bpm: Schema.Finite.check(between(20, 400)),
  timeSignature: Schema.Struct({ beats: Schema.Int.check(between(1, 32)), unit: Schema.Literals([2, 4, 8, 16]) }),
  key: Schema.optional(Schema.String),
  /** Part of the name of the MIDI output tracks play to unless they name their own; the studio default when absent. */
  port: Schema.optional(Schema.String),
  /**
   * The metronome click: when it sounds (while recording, by default) and
   * where: the computer's speakers (the default), or MIDI, on a channel (10,
   * the drum channel) of an output (the played track's, by default). `offset`
   * moves the speaker click, in milliseconds (negative: earlier).
   */
  click: Schema.optional(
    Schema.Struct({
      when: Schema.Literals(['record', 'always', 'off']),
      to: Schema.optional(Schema.Literals(['speakers', 'midi'])),
      channel: Channel,
      port: Schema.optional(Schema.String),
      offset: Schema.optional(Schema.Finite.check(between(-500, 500))),
    }),
  ),
  tracks: Schema.Array(Track),
  patterns: Schema.Array(Pattern),
  /** Counter for pattern ids, so an id is never reused after a delete. */
  nextPattern: Bar,
});

export type Note = typeof Note.Type;
export type Pattern = typeof Pattern.Type;
export type Clip = typeof Clip.Type;
export type Lane = typeof Lane.Type;
export type Track = typeof Track.Type;
export type Song = typeof Song.Type;
/** The working copy an edit changes. */
export type SongDraft = DeepMutable<Song>;

export class SongError extends Data.TaggedError('SongError')<{ readonly message: string }> {}

const fail = (message: string) => Effect.fail(new SongError({ message }));

export function emptySong(): SongDraft {
  return { name: 'Untitled', bpm: 120, timeSignature: { beats: 4, unit: 4 }, tracks: [], patterns: [], nextPattern: 1 };
}

/** Check a song after an edit; an edit must never leave it invalid. */
export const validateSong = (song: SongDraft) =>
  Schema.decodeUnknownEffect(Song)(song).pipe(
    Effect.mapError((e) => new SongError({ message: `that change would leave the song invalid: ${e.message}` })),
  );

export function beatsPerBar(song: Pick<Song, 'timeSignature'>): number {
  return (song.timeSignature.beats * 4) / song.timeSignature.unit;
}

// ---------------------------------------------------------------- pitches and chords

const NOTE_INDEX: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

const inRange = (n: number, label: string) =>
  Number.isInteger(n) && n >= 0 && n <= 127 ? Effect.succeed(n) : fail(`pitch ${label} is outside MIDI range 0-127`);

/** "C4", "F#3", "Bb2", a drum name like "kick", or a MIDI number → MIDI number. */
export const parsePitch = (value: string | number): Effect.Effect<number, SongError> => {
  if (typeof value === 'number') return inRange(value, String(value));
  const m = /^([A-Ga-g])([#b]*)(-?\d+)$/.exec(value.trim());
  if (!m) {
    const drum = drumNote(value);
    return drum !== undefined ? Effect.succeed(drum) : fail(`"${value}" is not a pitch or drum; write it like C4, F#3, Bb2 or kick`);
  }
  const accidental = [...m[2]].reduce((n, c) => n + (c === '#' ? 1 : -1), 0);
  return inRange((Number(m[3]) + 1) * 12 + NOTE_INDEX[m[1].toUpperCase()] + accidental, value);
};

export function pitchName(n: number): string {
  return `${NAMES[n % 12]}${Math.floor(n / 12) - 1}`;
}

const QUALITIES: ReadonlyArray<readonly [string, readonly number[]]> = [
  ['', [0, 4, 7]],
  ['m', [0, 3, 7]],
  ['7', [0, 4, 7, 10]],
  ['maj7', [0, 4, 7, 11]],
  ['m7', [0, 3, 7, 10]],
  ['mmaj7', [0, 3, 7, 11]],
  ['m7b5', [0, 3, 6, 10]],
  ['dim', [0, 3, 6]],
  ['dim7', [0, 3, 6, 9]],
  ['aug', [0, 4, 8]],
  ['sus2', [0, 2, 7]],
  ['sus4', [0, 5, 7]],
  ['6', [0, 4, 7, 9]],
  ['m6', [0, 3, 7, 9]],
  ['add9', [0, 4, 7, 14]],
  ['9', [0, 4, 7, 10, 14]],
  ['m9', [0, 3, 7, 10, 14]],
];

export interface ParsedChord {
  /** Pitch class of the root, 0 = C. */
  readonly root: number;
  /** Semitones above the root, as in QUALITIES. */
  readonly intervals: readonly number[];
  /** Pitch class of a slash bass ("C/E"), if any. */
  readonly bass?: number | undefined;
}

/** A chord symbol's root, intervals and slash bass: "C", "Am", "G7", "Fmaj7", "Dsus4", "C/E". */
export const parseChord = (symbol: string): Effect.Effect<ParsedChord, SongError> =>
  Effect.gen(function* () {
    const [body, bass] = symbol.trim().split('/');
    const m = /^([A-G])([#b]?)(.*)$/.exec(body);
    if (!m) return yield* fail(`"${symbol}" is not a chord symbol; write it like C, Am, G7, Fmaj7 or C/E`);
    const quality = m[3] === 'min' ? 'm' : m[3] === 'maj' ? '' : m[3];
    const intervals = QUALITIES.find(([q]) => q === quality)?.[1];
    if (!intervals) {
      return yield* fail(`unknown chord quality "${m[3]}" in ${symbol}; known: ${QUALITIES.map(([q]) => q || 'major').join(', ')}`);
    }
    const root = (yield* parsePitch(`${m[1]}${m[2]}4`)) % 12;
    const bassClass = bass ? (yield* parsePitch(`${bass}4`)) % 12 : undefined;
    return { root, intervals, ...(bassClass === undefined ? {} : { bass: bassClass }) };
  });

/**
 * A chord symbol → MIDI pitches with the root in `octave`: "C", "Am", "G7",
 * "Fmaj7", "Dsus4", or "C/E" (the slash bass goes below the chord).
 */
export const chordPitches = (symbol: string, octave = 4): Effect.Effect<number[], SongError> =>
  Effect.gen(function* () {
    const chord = yield* parseChord(symbol);
    const root = (octave + 1) * 12 + chord.root;
    const pitches = chord.intervals.map((i) => root + i);
    if (chord.bass !== undefined) {
      let b = (octave + 1) * 12 + chord.bass;
      while (b >= root) b -= 12;
      pitches.unshift(b);
    }
    return yield* Effect.forEach(pitches, (p) => inRange(p, symbol));
  });

/**
 * Keep each chord close to the one before it, the way a keyboard player would
 * play C G Am F without jumping: pick the inversion and octave of each chord
 * whose centre sits nearest the previous chord's.
 */
export function voiceLead(chords: readonly (readonly number[])[]): number[][] {
  const out: number[][] = [];
  for (const chord of chords) {
    const prev = out.at(-1);
    if (!prev) {
      out.push([...chord]);
      continue;
    }
    const centre = mean(prev);
    let best = [...chord];
    let bestCost = Infinity;
    for (const candidate of voicings(chord)) {
      const cost = Math.abs(mean(candidate) - centre);
      if (cost < bestCost && candidate.every((p) => p >= 0 && p <= 127)) {
        best = candidate;
        bestCost = cost;
      }
    }
    out.push(best);
  }
  return out;
}

const mean = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

function voicings(chord: readonly number[]): number[][] {
  const out: number[][] = [];
  for (const shift of [-12, 0, 12]) {
    let v = chord.map((p) => p + shift).sort((a, b) => a - b);
    for (let i = 0; i < chord.length; i++) {
      out.push(v);
      v = [...v.slice(1), v[0] + 12];
    }
  }
  return out;
}

// ---------------------------------------------------------------- building notes

export interface NoteInput {
  readonly pitch: string | number;
  readonly start: number;
  readonly duration: number;
  readonly velocity?: number | undefined;
}

export interface ChordInput {
  readonly symbol: string;
  readonly beats: number;
}

export interface DrumRowInput {
  /** A drum name ("kick", "snare", "closed-hat") or note. */
  readonly sound: string;
  /** One character per step: x hit, X accent, o ghost, . rest; spaces and | are ignored. */
  readonly steps: string;
}

export interface NotesInput {
  readonly notes?: readonly NoteInput[] | undefined;
  readonly drums?: readonly DrumRowInput[] | undefined;
  /** Length of a drum grid step in beats (default 0.25, a 16th note). */
  readonly stepBeats?: number | undefined;
  readonly chords?: readonly ChordInput[] | undefined;
  readonly octave?: number | undefined;
  readonly velocity?: number | undefined;
  readonly voiceLeading?: boolean | undefined;
}

/** Notes from explicit notes and/or a chord progression laid end to end from beat 0. */
const STEP_VELOCITY: Readonly<Record<string, number>> = { x: 100, X: 127, o: 60, '.': 0, '-': 0, _: 0 };

export const buildNotes = (input: NotesInput): Effect.Effect<Note[], SongError> =>
  Effect.gen(function* () {
    const velocity = input.velocity ?? 90;
    const notes: Note[] = yield* Effect.forEach(input.notes ?? [], (n) =>
      Effect.map(parsePitch(n.pitch), (pitch) => ({ pitch, start: n.start, duration: n.duration, velocity: n.velocity ?? velocity })),
    );
    const step = input.stepBeats ?? 0.25;
    for (const row of input.drums ?? []) {
      const pitch = yield* parsePitch(row.sound);
      const cells = [...row.steps.replace(/[\s|]/g, '')];
      for (const [i, c] of cells.entries()) {
        const hit = STEP_VELOCITY[c];
        if (hit === undefined) return yield* fail(`"${c}" in the ${row.sound} steps is not a step; use x (hit), X (accent), o (ghost) or . (rest)`);
        if (hit > 0) notes.push({ pitch, start: i * step, duration: step, velocity: hit });
      }
    }
    if (input.chords?.length) {
      const pitched = yield* Effect.forEach(input.chords, (c) => chordPitches(c.symbol, input.octave ?? 4));
      const voiced = input.voiceLeading === false ? pitched : voiceLead(pitched);
      let at = 0;
      input.chords.forEach((c, i) => {
        for (const pitch of voiced[i]) notes.push({ pitch, start: at, duration: c.beats, velocity });
        at += c.beats;
      });
    }
    return notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  });

// ---------------------------------------------------------------- lookups

export const findTrack = (song: SongDraft, number: number) => {
  const track = song.tracks.find((t) => t.number === number);
  return track
    ? Effect.succeed(track)
    : fail(`there is no track ${number}; tracks: ${song.tracks.map((t) => t.number).join(', ') || 'none yet'}`);
};

/** A pattern by id ("p3") or by name, ignoring case. */
export const findPattern = (song: SongDraft, ref: string) => {
  const lower = ref.trim().toLowerCase();
  const hit = song.patterns.find((p) => p.id === ref) ?? song.patterns.find((p) => p.name.toLowerCase() === lower);
  return hit
    ? Effect.succeed(hit)
    : fail(`no pattern "${ref}"; patterns: ${song.patterns.map((p) => `${p.id} (${p.name})`).join(', ') || 'none yet'}`);
};

// ---------------------------------------------------------------- edits

/** Create or change track `number`. A new track takes the next free MIDI channel, skipping drum channel 10. */
export const setTrack = (
  song: SongDraft,
  number: number,
  patch: {
    name?: string | undefined;
    program?: number | undefined;
    channel?: number | undefined;
    drums?: boolean | undefined;
    /** false: send no program change, so the device keeps its own sound; true sends `program` (or 0) again. */
    sendProgram?: boolean | undefined;
    /** A MIDI output name (or part of one); "" goes back to the default output. */
    port?: string | undefined;
  },
) =>
  Effect.sync(() => {
    const freeChannel = () => {
      const used = new Set(song.tracks.filter((t) => t.number !== number).map((t) => t.channel));
      return Array.from({ length: 16 }, (_, i) => i + 1).find((c) => c !== DRUM_CHANNEL && !used.has(c)) ?? 1;
    };
    let track = song.tracks.find((t) => t.number === number);
    if (!track) {
      // No program until a sound is chosen: a program change tells the device which sound to play.
      track = { number, name: `Track ${number}`, channel: patch.drums ? DRUM_CHANNEL : freeChannel(), clips: [] };
      song.tracks.push(track);
      song.tracks.sort((a, b) => a.number - b.number);
    }
    const before = soundName(track);
    // A track named after its sound (or still "Track 3") follows its sound when it changes.
    const automatic = /^Track \d+$/.test(track.name) || track.name === before || track.name === 'Drums';
    if (patch.drums === true) track.channel = DRUM_CHANNEL;
    if (patch.drums === false && track.channel === DRUM_CHANNEL) track.channel = freeChannel();
    if (patch.channel !== undefined) track.channel = patch.channel;
    if (patch.program !== undefined) track.program = patch.program;
    if (patch.sendProgram === false) delete track.program;
    else if (patch.sendProgram === true && track.program === undefined) track.program = patch.program ?? 0;
    if (patch.port !== undefined) {
      if (patch.port.trim()) track.port = patch.port.trim();
      else delete track.port;
    }
    if (patch.name !== undefined) track.name = patch.name;
    // Without a program, there's no sound name to follow: the name stays.
    else if (automatic && track.program !== undefined) track.name = track.channel === DRUM_CHANNEL ? 'Drums' : soundName(track);
    return track;
  });

export const isDrumTrack = (track: { readonly channel: number }) => track.channel === DRUM_CHANNEL;

/** Whether a pattern is written for a drum track, so its notes are drums. */
export const isDrumPattern = (song: Song | SongDraft, pattern: Pattern | DeepMutable<Pattern>) =>
  song.tracks.some((t) => t.number === pattern.track && isDrumTrack(t));

/** Notes past the end of a pattern would never play; say so rather than keep them silently. */
const checkNotes = (lengthBeats: number, notes: readonly Note[]) => {
  const late = notes.filter((n) => n.start >= lengthBeats);
  return late.length
    ? fail(`${late.length} note(s) start at or after beat ${lengthBeats}, the end of the ${lengthBeats}-beat pattern; make it longer or move them`)
    : Effect.void;
};

export const createPattern = (song: SongDraft, input: { name: string; lengthBeats: number; notes: Note[]; track?: number | undefined }) =>
  Effect.gen(function* () {
    if (input.track !== undefined) yield* findTrack(song, input.track);
    yield* checkNotes(input.lengthBeats, input.notes);
    const pattern: DeepMutable<Pattern> = { id: `p${song.nextPattern++}`, name: input.name, lengthBeats: input.lengthBeats, notes: input.notes };
    if (input.track !== undefined) pattern.track = input.track;
    song.patterns.push(pattern);
    return pattern;
  });

export const writeNotes = (song: SongDraft, ref: string, notes: Note[], mode: 'replace' | 'add') =>
  Effect.gen(function* () {
    const pattern = yield* findPattern(song, ref);
    const next = mode === 'replace' ? notes : [...pattern.notes, ...notes].sort((a, b) => a.start - b.start || a.pitch - b.pitch);
    yield* checkNotes(pattern.lengthBeats, next);
    pattern.notes = next;
    return pattern;
  });

export const editPattern = (song: SongDraft, ref: string, patch: { name?: string | undefined; lengthBeats?: number | undefined; track?: number | undefined }) =>
  Effect.gen(function* () {
    const pattern = yield* findPattern(song, ref);
    if (patch.track !== undefined) {
      yield* findTrack(song, patch.track);
      pattern.track = patch.track;
    }
    if (patch.lengthBeats !== undefined) {
      yield* checkNotes(patch.lengthBeats, pattern.notes);
      pattern.lengthBeats = patch.lengthBeats;
    }
    if (patch.name !== undefined) pattern.name = patch.name;
    return pattern;
  });

/** Place a pattern on a track from `bar`, replacing the clips it overlaps there. */
export const placePattern = (song: SongDraft, input: { pattern: string; track?: number | undefined; bar: number; bars?: number | undefined }) =>
  Effect.gen(function* () {
    const pattern = yield* findPattern(song, input.pattern);
    const number = input.track ?? pattern.track;
    if (number === undefined) return yield* fail(`pattern ${pattern.id} is not assigned to a track; say which track to place it on`);
    const track = yield* findTrack(song, number);
    const bars = input.bars ?? Math.max(1, Math.ceil(pattern.lengthBeats / beatsPerBar(song)));
    const clip = { pattern: pattern.id, bar: input.bar, bars };
    const end = clip.bar + clip.bars;
    track.clips = track.clips.filter((c) => c.bar + c.bars <= clip.bar || c.bar >= end);
    track.clips.push(clip);
    track.clips.sort((a, b) => a.bar - b.bar);
    return { track, clip, pattern };
  });

/** Remove the clips on a track that sound anywhere in bars `from`..`to`. */
export const removeClips = (song: SongDraft, number: number, from: number, to = from) =>
  Effect.map(findTrack(song, number), (track) => {
    const before = track.clips.length;
    track.clips = track.clips.filter((c) => c.bar + c.bars - 1 < from || c.bar > to);
    return before - track.clips.length;
  });

export const deletePattern = (song: SongDraft, ref: string) =>
  Effect.map(findPattern(song, ref), (pattern) => {
    song.patterns = song.patterns.filter((p) => p !== pattern);
    for (const t of song.tracks) t.clips = t.clips.filter((c) => c.pattern !== pattern.id);
    return pattern;
  });

export function songBars(song: Song | SongDraft): number {
  return Math.max(0, ...song.tracks.flatMap((t) => t.clips.map((c) => c.bar + c.bars - 1)));
}

// ---------------------------------------------------------------- descriptions (read by the model)

export function describeSong(song: Song | SongDraft): string {
  const lines = [
    `"${song.name}" · ${song.bpm} bpm · ${song.timeSignature.beats}/${song.timeSignature.unit}${song.key ? ` · key ${song.key}` : ''} · ${songBars(song)} bars${song.port ? ` · default output "${song.port}"` : ''}`,
    'Tracks:',
  ];
  if (!song.tracks.length) lines.push('  (none)');
  for (const t of song.tracks) {
    const clips = t.clips
      .map((c) => {
        const lanes = c.automation?.length ? ` (automating ${c.automation.map((l) => (l.label ? `${l.label} CC ${l.cc}` : `CC ${l.cc}`)).join(', ')})` : '';
        return `${c.pattern} at bar ${c.bar}${c.bars > 1 ? `-${c.bar + c.bars - 1}` : ''}${lanes}`;
      })
      .join(', ');
    const program = t.program === undefined ? 'no program change' : `program ${t.program}`;
    const sound = isDrumTrack(t) ? `drums, ${soundName(t)} (${program})` : `${soundName(t)} (${program})`;
    const port = t.port ? ` · output "${t.port}"` : '';
    lines.push(`  ${t.number}. ${t.name} · ${sound} · channel ${t.channel}${port}${clips ? ` · ${clips}` : ''}`);
  }
  lines.push('Patterns:');
  if (!song.patterns.length) lines.push('  (none)');
  for (const p of song.patterns) {
    lines.push(`  ${p.id} "${p.name}" · ${p.lengthBeats} beats · ${p.notes.length} notes${p.track !== undefined ? ` · for track ${p.track}` : ''}`);
  }
  return lines.join('\n');
}

/**
 * A pattern's notes grouped by start: "beat 0: C4 E4 G4 · 1 beat". Drums on a
 * 16th grid are shown as the grid they were written as: "kick  x...x...".
 */
export function describePattern(pattern: Pattern | DeepMutable<Pattern>, drums = false): string {
  if (drums && pattern.notes.every((n) => Number.isInteger(n.start * 4))) return drumGrid(pattern);
  const name = (pitch: number) => (drums ? drumName(pitch) : pitchName(pitch));
  const byStart = new Map<number, Note[]>();
  for (const n of pattern.notes) byStart.set(n.start, [...(byStart.get(n.start) ?? []), n]);
  const lines = [`${pattern.id} "${pattern.name}" · ${pattern.lengthBeats} beats${pattern.track !== undefined ? ` · for track ${pattern.track}` : ''}`];
  for (const [start, notes] of [...byStart].sort((a, b) => a[0] - b[0])) {
    const same = notes.every((n) => n.duration === notes[0].duration);
    const text = notes.map((n) => name(n.pitch) + (same ? '' : `(${n.duration})`)).join(' ');
    lines.push(`  beat ${start}: ${text}${same ? ` · ${notes[0].duration} beat${notes[0].duration === 1 ? '' : 's'}` : ''}`);
  }
  return lines.join('\n');
}

function drumGrid(pattern: Pattern | DeepMutable<Pattern>): string {
  const steps = Math.ceil(pattern.lengthBeats * 4);
  const rows = new Map<number, string[]>();
  for (const n of pattern.notes) {
    const row = rows.get(n.pitch) ?? Array.from({ length: steps }, () => '.');
    row[n.start * 4] = n.velocity >= 115 ? 'X' : n.velocity < 75 ? 'o' : 'x';
    rows.set(n.pitch, row);
  }
  const width = Math.max(0, ...[...rows.keys()].map((p) => drumName(p).length));
  const lines = [`${pattern.id} "${pattern.name}" · ${pattern.lengthBeats} beats${pattern.track !== undefined ? ` · for track ${pattern.track}` : ''} · drums in 16ths`];
  for (const [pitch, row] of [...rows].sort((a, b) => a[0] - b[0])) {
    // A bar line every 4 beats, as the grid was written.
    const cells = row.map((c, i) => (i > 0 && i % 16 === 0 ? `|${c}` : c)).join('');
    lines.push(`  ${drumName(pitch).padEnd(width)}  ${cells}`);
  }
  return lines.join('\n');
}
