// Song → timed MIDI messages for the player. Pure.
//
// A render covers a range of bars and starts at beat 0. Every track's program
// change comes first, so a render played from anywhere sets up its sounds.
// A clip longer than its pattern loops the pattern; notes are cut at the end
// of their clip and of the range. A clip's automation becomes CC messages
// along its ramps, and every automated CC is first set to its value where the
// render starts, so playing from anywhere (or looping) sounds the same each time.

import { type Point, valueAt } from './automation.ts';
export { soundsDuringCountIn } from './countin.ts';
import { SPEAKERS } from './schedule.ts';
export { SPEAKERS };
import { beatsPerBar, type Song, type SongDraft } from './song.ts';

/** How finely a ramp is followed, in beats; a CC is only sent when its 0-127 value changes. */
const CC_STEP = 1 / 16;

export interface RenderEvent {
  /** Beats from the start of the render. */
  readonly beat: number;
  /** The MIDI output it goes to: the part of a port name a track asked for, or the default. */
  readonly out: string;
  /** Raw MIDI bytes. Notes are note-ons; the player sends their note-offs. */
  readonly data: readonly number[];
  /** For note-ons: length in beats. */
  readonly duration?: number;
  /** The metronome click, not the music: it sounds during a recording's count-in. */
  readonly click?: boolean;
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
  const chase: RenderEvent[] = [];
  const timed: { event: RenderEvent; order: number }[] = [];
  for (const track of song.tracks) {
    const ch = track.channel - 1;
    const out = track.port ?? defaultPort;
    // A track without a program leaves the device's sound alone.
    if (track.program !== undefined) programs.push({ beat: 0, out, data: [0xc0 | ch, track.program] });
    /** This track's automation per CC in song time, to know each CC's value where the render starts. */
    const lanes = new Map<number, Point[]>();
    for (const clip of track.clips) {
      const clipStart = (clip.bar - 1) * bpb;
      const clipEnd = clipStart + clip.bars * bpb;
      for (const lane of clip.automation ?? []) {
        const points = lane.points.map((p) => ({ beat: clipStart + p.beat, value: p.value })).filter((p) => p.beat <= clipEnd + 1e-9);
        lanes.set(lane.cc, [...(lanes.get(lane.cc) ?? []), ...points]);
        for (const e of ccRamp(points, clipEnd)) {
          if (e.beat >= start && e.beat < end) timed.push({ event: { beat: e.beat - start, out, data: [0xb0 | ch, lane.cc, e.value] }, order: 0 });
        }
      }
      const pattern = song.patterns.find((p) => p.id === clip.pattern);
      if (!pattern || pattern.lengthBeats <= 0) continue;
      if (clipEnd <= start || clipStart >= end) continue;
      for (let loop = clipStart; loop < clipEnd; loop += pattern.lengthBeats) {
        for (const n of pattern.notes) {
          const at = loop + n.start;
          if (at >= clipEnd || at < start || at >= end) continue;
          const duration = Math.min(n.duration, clipEnd - at, end - at);
          timed.push({ event: { beat: at - start, out, data: [0x90 | ch, n.pitch, n.velocity], duration }, order: 1 });
        }
      }
    }
    for (const [cc, points] of lanes) {
      const value = valueAt([...points].sort((a, b) => a.beat - b.beat), start);
      if (value !== undefined) chase.push({ beat: 0, out, data: [0xb0 | ch, cc, Math.round(value)] });
    }
  }
  // In time order; at the same moment, controllers before notes, so a note starts with its sound set.
  timed.sort((a, b) => a.event.beat - b.event.beat || a.order - b.order);
  return { events: [...programs, ...chase, ...timed.map((t) => t.event)], length: end - start };
}

/** A lane's points as CC values along the way: one wherever the rounded value changes, up to the clip's end. */
function ccRamp(points: readonly Point[], clipEnd: number): Point[] {
  const out: Point[] = [];
  let last: number | undefined;
  const emit = (beat: number, value: number) => {
    const v = Math.max(0, Math.min(127, Math.round(value)));
    if (v !== last && beat <= clipEnd + 1e-9) out.push({ beat, value: v });
    last = v;
  };
  points.forEach((p, i) => {
    const prev = points[i - 1];
    if (prev) for (let t = prev.beat + CC_STEP; t < p.beat - 1e-9; t += CC_STEP) emit(t, valueAt([prev, p], t)!);
    emit(p.beat, p.value);
  });
  return out;
}

/** Every output a song plays to: the default, each track's own, and a MIDI click's. */
export function outputsOf(song: Song | SongDraft, defaultPort: string): string[] {
  const click = song.click?.to === 'midi' && song.click.port ? [song.click.port] : [];
  return [...new Set([defaultPort, ...song.tracks.flatMap((t) => (t.port ? [t.port] : [])), ...click])];
}

/** The click: a rim (GM drum note 37) on every beat, louder on each bar's first. */
export const CLICK_NOTE = 37;

/**
 * Where the click goes: the speakers (SPEAKERS) unless set to MIDI or the
 * speakers can't be used; MIDI goes to its own output, else `fallbackPort`,
 * on its channel, else 10.
 */
export function clickSettings(song: Song | SongDraft, fallbackPort: string, speakers = true) {
  const when = song.click?.when ?? 'record';
  const channel = song.click?.channel ?? 10;
  const wanted = song.click?.to ?? 'speakers';
  const out = wanted === 'speakers' && speakers ? SPEAKERS : (song.click?.port ?? fallbackPort);
  return { when, channel, out, wanted, offset: song.click?.offset ?? 0 };
}

/**
 * Click events for `length` beats from beat `from` of the song (bars count
 * from beat 0), as a render's events: beats from the start of the render.
 */
export function clickEvents(song: Song | SongDraft, length: number, out: string, channel: number, from = 0): RenderEvent[] {
  const bpb = beatsPerBar(song);
  const events: RenderEvent[] = [];
  for (let beat = Math.ceil(from - 1e-9) || 0; beat < from + length - 1e-9; beat++) {
    const downbeat = Math.abs(beat % bpb) < 1e-9;
    events.push({ beat: beat - from, out, data: [0x90 | (channel - 1), CLICK_NOTE, downbeat ? 120 : 72], duration: 0.1, click: true });
  }
  return events;
}

/** A render with the click added, kept in time order (controllers and programs first at the same beat). */
export function withClick(rendered: Rendered, click: readonly RenderEvent[]): Rendered {
  if (!click.length) return rendered;
  const first = rendered.events.filter((e) => e.beat === 0 && (e.data[0] & 0xf0) !== 0x90);
  const rest = rendered.events.slice(first.length);
  const timed = [...rest, ...click].sort((a, b) => a.beat - b.beat || Number((a.data[0] & 0xf0) === 0x90) - Number((b.data[0] & 0xf0) === 0x90));
  return { events: [...first, ...timed], length: rendered.length };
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
  const program = track ? track.program : 0;
  const events: RenderEvent[] = program === undefined ? [] : [{ beat: 0, out, data: [0xc0 | ch, program] }];
  for (const n of [...pattern.notes].sort((a, b) => a.start - b.start)) {
    events.push({ beat: n.start, out, data: [0x90 | ch, n.pitch, n.velocity], duration: Math.min(n.duration, pattern.lengthBeats - n.start) });
  }
  return { events, length: pattern.lengthBeats };
}
