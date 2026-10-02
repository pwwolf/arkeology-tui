// Laying the arrangement out in a given width: which bars each column shows,
// where the bar numbers go, and which clip fills each stretch of a track.
// Pure, so the song panel only has to colour it.
//
// A short song gets wide columns with room for pattern names. A long one
// narrows down to a character per bar, then several bars per character, so the
// whole song always fits.

import type { Clip } from './song.ts';

export interface Layout {
  readonly from: number;
  readonly to: number;
  /** Bars each column covers: 1, or more when the bars don't fit one per character. */
  readonly barsPerCol: number;
  /** Characters per column. */
  readonly colWidth: number;
  readonly cols: number;
}

/** The widest a bar gets, so a short song doesn't stretch across the screen. */
const MAX_COL_WIDTH = 8;

/**
 * The most bars one character shows. Squeezed further, short clips vanish
 * into their neighbours; a longer song scrolls instead.
 */
export const MAX_BARS_PER_COL = 2;

/**
 * The bars to show of a song `total` bars long in `width` characters: all of
 * them when they fit at MAX_BARS_PER_COL, otherwise as many as fit, from
 * `start` (clamped so the window stays inside the song).
 */
export function barWindow(total: number, width: number, start: number): { from: number; to: number; scrolls: boolean } {
  const fit = Math.max(1, width) * MAX_BARS_PER_COL;
  if (total <= fit) return { from: 1, to: total, scrolls: false };
  const from = Math.min(Math.max(1, start), total - fit + 1);
  return { from, to: from + fit - 1, scrolls: true };
}

export function layout(from: number, to: number, width: number): Layout {
  const bars = Math.max(1, to - from + 1);
  const room = Math.max(1, width);
  if (bars <= room) return { from, to, barsPerCol: 1, colWidth: Math.min(MAX_COL_WIDTH, Math.floor(room / bars)), cols: bars };
  const barsPerCol = Math.ceil(bars / room);
  return { from, to, barsPerCol, colWidth: 1, cols: Math.ceil(bars / barsPerCol) };
}

/** The column showing `bar`, or undefined outside the layout. */
export function columnOf(l: Layout, bar: number): number | undefined {
  return bar < l.from || bar > l.to ? undefined : Math.floor((bar - l.from) / l.barsPerCol);
}

/**
 * Bar numbers spaced so they don't run into each other: every bar when there
 * is room, otherwise every 2, 4, 8 ... bars, counting from bar 1.
 */
export function ruler(l: Layout): string {
  const chars = Array.from({ length: l.cols * l.colWidth }, () => ' ');
  const perBar = l.colWidth / l.barsPerCol;
  let step = 1;
  while (step * perBar < 4 && step < 4096) step *= 2;
  let free = 0;
  for (let bar = l.from; bar <= l.to; bar++) {
    if ((bar - 1) % step !== 0 && bar !== l.from) continue;
    const at = columnOf(l, bar)! * l.colWidth;
    const label = String(bar);
    if (at < free || at + label.length > chars.length) continue;
    for (let i = 0; i < label.length; i++) chars[at + i] = label[i];
    free = at + label.length + 1;
  }
  return chars.join('');
}

export interface Run {
  readonly col: number;
  readonly cols: number;
  /** The clip filling these columns, or null for silence. */
  readonly clip: Clip | null;
}

/** A track's columns as runs of the same clip (or of nothing). */
export function runs(l: Layout, clips: readonly Clip[]): Run[] {
  const at = (col: number): Clip | null => {
    const first = l.from + col * l.barsPerCol;
    const last = Math.min(l.to, first + l.barsPerCol - 1);
    return clips.find((c) => c.bar <= last && c.bar + c.bars - 1 >= first) ?? null;
  };
  const out: Run[] = [];
  for (let col = 0; col < l.cols; col++) {
    const clip = at(col);
    const prev = out.at(-1);
    if (prev && prev.clip === clip) out[out.length - 1] = { ...prev, cols: prev.cols + 1 };
    else out.push({ col, cols: 1, clip });
  }
  return out;
}

/** The text of a clip's run: its id and name if they fit, then the id, leaving a gap before the next clip. */
export function clipLabel(chars: number, id: string, name: string): string {
  if (chars < 3) return ' '.repeat(chars);
  for (const label of [`${id} ${name}`, id]) if (label.length <= chars - 1) return label.padEnd(chars - 1) + ' ';
  return id.slice(0, chars - 1) + ' ';
}
