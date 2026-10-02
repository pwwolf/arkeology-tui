// Song → timed MIDI messages for the player. Pure.
//
// A render covers a range of bars and starts at beat 0. Every track's program
// change comes first, so a render played from anywhere sets up its sounds.
// A clip longer than its pattern loops the pattern; notes are cut at the end
// of their clip and of the range.

import { beatsPerBar, type Song, type SongDraft } from './song.ts';

export interface RenderEvent {
  /** Beats from the start of the render. */
  readonly beat: number;
  /** The MIDI output it goes to: the part of a port name a track asked for, or the default. */
  readonly out: string;
  /** Raw MIDI bytes. Notes are note-ons; the player sends their note-offs. */
  readonly data: readonly number[];
  /** For note-ons: length in beats. */
  readonly duration?: number;
}

export interface Range {
  /** First bar, from 1. */
  readonly fromBar: number;
  /** Last bar played (inclusive); defaults to the end of the song. */
  readonly toBar?: number | undefined;
}

export interface Rendered {
  readonly events: RenderEvent[];
  /** Length in beats. */
  readonly length: number;
}

/** `defaultPort` is the output for tracks that don't name one. */
export function renderSong(song: Song | SongDraft, range: Range, defaultPort: string): Rendered {
  const bpb = beatsPerBar(song);
  const songEnd = Math.max(0, ...song.tracks.flatMap((t) => t.clips.map((c) => (c.bar + c.bars - 1) * bpb)));
  const start = (range.fromBar - 1) * bpb;
  const end = range.toBar === undefined ? songEnd : range.toBar * bpb;
  if (end <= start) return { events: [], length: 0 };

  const programs: RenderEvent[] = [];
  const notes: RenderEvent[] = [];
  for (const track of song.tracks) {
    const ch = track.channel - 1;
    const out = track.port ?? defaultPort;
    programs.push({ beat: 0, out, data: [0xc0 | ch, track.program] });
    for (const clip of track.clips) {
      const pattern = song.patterns.find((p) => p.id === clip.pattern);
      if (!pattern || pattern.lengthBeats <= 0) continue;
      const clipStart = (clip.bar - 1) * bpb;
      const clipEnd = clipStart + clip.bars * bpb;
      if (clipEnd <= start || clipStart >= end) continue;
      for (let loop = clipStart; loop < clipEnd; loop += pattern.lengthBeats) {
        for (const n of pattern.notes) {
          const at = loop + n.start;
          if (at >= clipEnd || at < start || at >= end) continue;
          const duration = Math.min(n.duration, clipEnd - at, end - at);
          notes.push({ beat: at - start, out, data: [0x90 | ch, n.pitch, n.velocity], duration });
        }
      }
    }
  }
  notes.sort((a, b) => a.beat - b.beat);
  return { events: [...programs, ...notes], length: end - start };
}

/** Every output a song plays to: the default and each track's own. */
export function outputsOf(song: Song | SongDraft, defaultPort: string): string[] {
  return [...new Set([defaultPort, ...song.tracks.flatMap((t) => (t.port ? [t.port] : []))])];
}

/**
 * One pattern on its own, to loop: on the track it is written for, else the
 * first track that plays it, else channel 1 of the default output.
 */
export function renderPattern(song: Song | SongDraft, patternId: string, defaultPort: string): Rendered {
  const pattern = song.patterns.find((p) => p.id === patternId);
  if (!pattern) return { events: [], length: 0 };
  const track =
    song.tracks.find((t) => t.number === pattern.track) ?? song.tracks.find((t) => t.clips.some((c) => c.pattern === patternId));
  const ch = (track?.channel ?? 1) - 1;
  const out = track?.port ?? defaultPort;
  const events: RenderEvent[] = [{ beat: 0, out, data: [0xc0 | ch, track?.program ?? 0] }];
  for (const n of [...pattern.notes].sort((a, b) => a.start - b.start)) {
    events.push({ beat: n.start, out, data: [0x90 | ch, n.pitch, n.velocity], duration: Math.min(n.duration, pattern.lengthBeats - n.start) });
  }
  return { events, length: pattern.lengthBeats };
}
