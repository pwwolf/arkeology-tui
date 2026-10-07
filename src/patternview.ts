// A pattern for people to look at: where it is used, and its notes drawn as
// a drum grid or a piano roll that fits the width. Pure; the TUI colours it.

import { drumName } from './gm.ts';
import { beatsPerBar, type Pattern, pitchName, type Song, type SongDraft } from './song.ts';

type AnyPattern = Pattern | SongDraft['patterns'][number];

/** "track 3: bars 9-15, 17-32", or "unused". */
export function patternUsage(song: Song | SongDraft, id: string): string {
  const uses = song.tracks.flatMap((t) => {
    const clips = t.clips.filter((c) => c.pattern === id);
    if (!clips.length) return [];
    const bars = clips.map((c) => (c.bars > 1 ? `${c.bar}-${c.bar + c.bars - 1}` : `${c.bar}`));
    return [`track ${t.number}: bar${clips.length > 1 || clips[0].bars > 1 ? 's' : ''} ${bars.join(', ')}`];
  });
  return uses.join('; ') || 'unused';
}

/** "4 beats · for track 3 · track 3: bars 9-15" */
export function patternSummary(song: Song | SongDraft, pattern: AnyPattern): string {
  const bpb = beatsPerBar(song);
  const length = pattern.lengthBeats % bpb === 0 ? `${pattern.lengthBeats / bpb} bar${pattern.lengthBeats === bpb ? '' : 's'}` : `${pattern.lengthBeats} beats`;
  const notes = `${pattern.notes.length} note${pattern.notes.length === 1 ? '' : 's'}`;
  return [length, notes, patternUsage(song, pattern.id)].join(' · ');
}

export interface Roll {
  /** One label per row, top to bottom. */
  readonly labels: readonly string[];
  /** One string per row: "█" a note starts, "─" it holds, "·" silence, "|" a bar line. */
  readonly rows: readonly string[];
  /** Beats per character. */
  readonly stepBeats: number;
}

/**
 * The notes as rows of characters, one row per pitch (or drum), time going
 * right. Steps are 16ths when they fit in `width`, otherwise 8ths, quarters
 * and so on. Drums get a row per drum used; other notes every pitch from the
 * lowest to the highest, or only the pitches used when that range is tall.
 */
export function roll(pattern: AnyPattern, drums: boolean, width: number, beatsInBar = 4, maxRows = 24): Roll {
  let stepBeats = 0.25;
  const labelWidth = 5;
  const columns = (step: number) => {
    const steps = Math.ceil(pattern.lengthBeats / step);
    return steps + Math.floor((steps - 1) / Math.max(1, Math.round(beatsInBar / step)));
  };
  while (columns(stepBeats) > width - labelWidth && stepBeats < pattern.lengthBeats) stepBeats *= 2;
  const steps = Math.ceil(pattern.lengthBeats / stepBeats);
  const perBar = Math.max(1, Math.round(beatsInBar / stepBeats));

  const used = [...new Set(pattern.notes.map((n) => n.pitch))].sort((a, b) => b - a);
  let pitches = used;
  if (!drums && used.length) {
    const top = used[0];
    const bottom = used.at(-1)!;
    if (top - bottom + 1 <= maxRows) pitches = Array.from({ length: top - bottom + 1 }, (_, i) => top - i);
  }
  const rows = pitches.map((pitch) => {
    const cells = Array.from({ length: steps }, () => '·');
    for (const n of pattern.notes) {
      if (n.pitch !== pitch) continue;
      // To the nearest step: a strum landing a few milliseconds early belongs to its beat.
      const first = Math.min(steps - 1, Math.round(n.start / stepBeats));
      const last = Math.min(steps - 1, Math.max(first, Math.ceil((n.start + n.duration) / stepBeats - 1e-9) - 1));
      // Drums are hits; other notes show how long they hold.
      if (!drums) for (let i = first + 1; i <= last; i++) if (cells[i] === '·') cells[i] = '─';
      cells[first] = drums ? (n.velocity >= 115 ? 'X' : n.velocity < 75 ? 'o' : 'x') : '█';
    }
    return cells.map((c, i) => (i > 0 && i % perBar === 0 ? `|${c}` : c)).join('');
  });
  return { labels: pitches.map((p) => (drums ? drumName(p) : pitchName(p))), rows, stepBeats };
}
