// Editing a pattern by hand: a cursor on a grid of pitches by steps, and the
// edits a key makes. Pure: each edit takes the notes and returns new notes and
// where the cursor goes; the TUI draws it and the Studio saves it.
//
// The grid is a view, not a quantizer: notes keep their exact timing (a
// humanized strum stays humanized) unless you move them, and a note belongs to
// the cell its start is nearest to.

import { drumName, drumNote } from './gm.ts';
import { type Note, pitchName } from './song.ts';

export interface Cursor {
  /** Step from the start of the pattern. */
  readonly step: number;
  readonly pitch: number;
}

export interface Grid {
  /** Beats per step: 0.25 for 16ths. */
  readonly stepBeats: number;
  readonly steps: number;
}

export const grid = (lengthBeats: number, stepBeats: number): Grid => ({ stepBeats, steps: Math.max(1, Math.ceil(lengthBeats / stepBeats - 1e-9)) });

/** The step a note starts in: its nearest. */
export const stepOf = (note: Pick<Note, 'start'>, g: Grid) => Math.min(g.steps - 1, Math.round(note.start / g.stepBeats));

/** The note at the cursor: starting in its cell, or else sounding through it; the latest if several. */
export function noteAt(notes: readonly Note[], c: Cursor, g: Grid): Note | undefined {
  const t = c.step * g.stepBeats;
  const same = notes.filter((n) => n.pitch === c.pitch);
  return (
    same.filter((n) => stepOf(n, g) === c.step).at(-1) ??
    same.filter((n) => n.start <= t + 1e-9 && n.start + n.duration > t + 1e-9).sort((a, b) => a.start - b.start).at(-1)
  );
}

export interface Edit {
  readonly notes: Note[];
  readonly cursor: Cursor;
  /** For the status line: what the key did. */
  readonly did: string;
}

const sorted = (notes: Note[]) => notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
const without = (notes: readonly Note[], note: Note) => notes.filter((n) => n !== note);
const label = (pitch: number, drums: boolean) => (drums ? drumName(pitch) : pitchName(pitch));

/** Enter: a note at the cursor goes; otherwise one is added there, `length` steps long. */
export function toggle(notes: readonly Note[], c: Cursor, g: Grid, length: number, velocity: number, drums = false): Edit {
  const here = noteAt(notes, c, g);
  if (here && stepOf(here, g) === c.step) return { notes: without(notes, here), cursor: c, did: `removed ${label(c.pitch, drums)}` };
  const note = { pitch: c.pitch, start: c.step * g.stepBeats, duration: Math.max(g.stepBeats, length * g.stepBeats), velocity };
  return { notes: sorted([...notes, note]), cursor: c, did: `added ${label(c.pitch, drums)}` };
}

export function remove(notes: readonly Note[], c: Cursor, g: Grid, drums = false): Edit {
  const here = noteAt(notes, c, g);
  return here ? { notes: without(notes, here), cursor: c, did: `removed ${label(here.pitch, drums)}` } : { notes: [...notes], cursor: c, did: 'no note here' };
}

/** [ and ]: a step shorter or longer, never shorter than a step or past the pattern's end. */
export function resize(notes: readonly Note[], c: Cursor, g: Grid, by: 1 | -1): Edit {
  const here = noteAt(notes, c, g);
  if (!here) return { notes: [...notes], cursor: c, did: 'no note here' };
  const end = g.steps * g.stepBeats;
  const duration = Math.min(end - here.start, Math.max(g.stepBeats, here.duration + by * g.stepBeats));
  const changed = { ...here, duration: round(duration) };
  return { notes: sorted([...without(notes, here), changed]), cursor: c, did: `length ${fmt(changed.duration)} beats` };
}

/** - and +: softer or louder by 10. */
export function revoice(notes: readonly Note[], c: Cursor, g: Grid, by: number): Edit {
  const here = noteAt(notes, c, g);
  if (!here) return { notes: [...notes], cursor: c, did: 'no note here' };
  const changed = { ...here, velocity: Math.max(1, Math.min(127, here.velocity + by)) };
  return { notes: sorted([...without(notes, here), changed]), cursor: c, did: `velocity ${changed.velocity}` };
}

/** Shift+arrows: the note at the cursor moves a step or a semitone, and the cursor with it. */
export function move(notes: readonly Note[], c: Cursor, g: Grid, steps: number, semitones: number, drums = false): Edit {
  const here = noteAt(notes, c, g);
  if (!here) return { notes: [...notes], cursor: c, did: 'no note here' };
  // Drums move between drum rows, not semitones: the next drum up or down the list.
  const pitch = drums && semitones ? nextRow(drumRows(notes), here.pitch, semitones) : here.pitch + semitones;
  const start = here.start + steps * g.stepBeats;
  if (start < -1e-9 || start >= g.steps * g.stepBeats - 1e-9 || pitch < 0 || pitch > 127) return { notes: [...notes], cursor: c, did: "can't move further" };
  const changed = { ...here, start: round(Math.max(0, start)), pitch };
  return { notes: sorted([...without(notes, here), changed]), cursor: { step: c.step + steps, pitch }, did: `moved to ${label(pitch, drums)}` };
}

const round = (x: number) => Math.round(x * 10000) / 10000;
const fmt = (x: number) => String(round(x));

// ---------------------------------------------------------------- rows

/** Drums every kit has, so you can add one the pattern doesn't use yet. */
const COMMON_DRUMS = ['kick', 'snare', 'clap', 'closed-hat', 'open-hat', 'low-tom', 'mid-tom', 'high-tom', 'crash', 'ride'];

/** The rows of a drum pattern, top to bottom: the common drums and any others it uses. */
export function drumRows(notes: readonly Note[]): number[] {
  const rows = new Set(COMMON_DRUMS.map((d) => drumNote(d)!));
  for (const n of notes) rows.add(n.pitch);
  return [...rows].sort((a, b) => b - a);
}

/** The row `by` rows away from `pitch`, in a list of rows top to bottom (positive: up). */
export function nextRow(rows: readonly number[], pitch: number, by: number): number {
  const i = rows.indexOf(pitch);
  if (i < 0) return rows[0] ?? pitch;
  return rows[Math.max(0, Math.min(rows.length - 1, i - by))];
}

/**
 * The rows of a melodic pattern, top to bottom: every semitone from a little
 * above its highest note to a little below its lowest, around middle C when
 * empty, and always including the cursor.
 */
export function melodicRows(notes: readonly Note[], cursorPitch: number): number[] {
  const pitches = [...notes.map((n) => n.pitch), cursorPitch];
  const top = Math.min(127, Math.max(...pitches, notes.length ? 0 : 72) + 2);
  const bottom = Math.max(0, Math.min(...pitches, notes.length ? 127 : 48) - 2);
  return Array.from({ length: top - bottom + 1 }, (_, i) => top - i);
}

/** Keep `cursor` inside a window of `size` items starting at `first`. */
export function scrollTo(first: number, size: number, cursor: number, total: number): number {
  let f = first;
  if (cursor < f) f = cursor;
  if (cursor >= f + size) f = cursor - size + 1;
  return Math.max(0, Math.min(f, Math.max(0, total - size)));
}

