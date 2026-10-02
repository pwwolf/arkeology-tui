// Automation: a CC changing over time on a track, for a filter sweep or a
// resonance rise. It belongs to the clips it plays over, not to the pattern
// (another placement of the pattern doesn't get it) and not to the song's
// timeline (moving the clip takes it along). A sweep across several clips is
// split between them, each part timed from its clip's start.
//
// People and the model give positions as bars and beats from 1; inside, they
// are beats from the start of the song (here) or of the clip (stored).

import { Effect } from 'effect';
import { beatsPerBar, findTrack, type Song, SongError, type SongDraft } from './song.ts';

type Clip = SongDraft['tracks'][number]['clips'][number];

const fail = (message: string) => Effect.fail(new SongError({ message }));
const EPS = 1e-6;

export interface PointIn {
  readonly bar: number;
  /** Beat in the bar, from 1 (default 1); fractions are fine. */
  readonly beat?: number | undefined;
  /** CC value 0-127. */
  readonly value: number;
}

export interface Point {
  readonly beat: number;
  readonly value: number;
}

/** The value at `t` along points sorted by beat: straight lines between them, held before the first and after the last. */
export function valueAt(points: readonly Point[], t: number): number | undefined {
  if (!points.length) return undefined;
  if (t <= points[0].beat) return points[0].value;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (t <= b.beat) return b.beat - a.beat < EPS ? b.value : a.value + ((b.value - a.value) * (t - a.beat)) / (b.beat - a.beat);
  }
  return points.at(-1)!.value;
}

/** "bar 2", "bar 2 beat 3", "bar 2 beat 2.5" for a beat from the start of the song. */
export function position(beat: number, bpb: number): string {
  const bar = Math.floor(beat / bpb + EPS) + 1;
  const inBar = Math.round((beat - (bar - 1) * bpb) * 1000) / 1000;
  return inBar < EPS ? `bar ${bar}` : `bar ${bar} beat ${inBar + 1}`;
}

const span = (clip: Clip, bpb: number) => ({ start: (clip.bar - 1) * bpb, end: (clip.bar - 1 + clip.bars) * bpb });
const barsText = (from: number, to: number) => (to > from ? `bars ${from}-${to}` : `bar ${from}`);

/**
 * Automate `cc` on a track through `points` (in song time), replacing what
 * that CC did there before. Each clip the points cover gets its part.
 */
export const setAutomation = (
  song: SongDraft,
  input: { track: number; cc: number; label?: string | undefined; points: readonly PointIn[] },
) =>
  Effect.gen(function* () {
    const track = yield* findTrack(song, input.track);
    const bpb = beatsPerBar(song);
    if (!input.points.length) return yield* fail('give at least one point');
    for (const p of input.points) {
      const beat = p.beat ?? 1;
      if (beat < 1 || beat >= bpb + 1) return yield* fail(`beat ${beat} is outside a ${bpb}-beat bar; beats count from 1`);
    }
    const points = input.points.map((p) => ({ beat: (p.bar - 1) * bpb + ((p.beat ?? 1) - 1), value: p.value })).sort((a, b) => a.beat - b.beat);
    const first = points[0].beat;
    const last = points.at(-1)!.beat;

    const covered: string[] = [];
    for (const clip of [...track.clips].sort((a, b) => a.bar - b.bar)) {
      const { start, end } = span(clip, bpb);
      const lo = Math.max(start, first);
      const hi = Math.min(end, last);
      if (lo > hi + EPS || lo >= end - EPS) continue;
      // The stretch inside this clip, with its value where it enters and leaves.
      const segment = [
        { beat: lo, value: valueAt(points, lo)! },
        ...points.filter((p) => p.beat > lo + EPS && p.beat < hi - EPS),
        ...(hi > lo + EPS ? [{ beat: hi, value: valueAt(points, hi)! }] : []),
      ].map((p) => ({ beat: round(p.beat - start), value: Math.round(p.value) }));
      clip.automation ??= [];
      let lane = clip.automation.find((l) => l.cc === input.cc);
      if (!lane) {
        lane = { cc: input.cc, points: [] };
        clip.automation.push(lane);
      }
      if (input.label) lane.label = input.label;
      const from = lo - start - EPS;
      const to = hi - start + EPS;
      lane.points = [...lane.points.filter((p) => p.beat < from || p.beat > to), ...segment].sort((a, b) => a.beat - b.beat);
      covered.push(`${clip.pattern} at ${barsText(clip.bar, clip.bar + clip.bars - 1)}`);
    }
    const fromBar = Math.floor(first / bpb) + 1;
    const toBar = Math.max(fromBar, Math.ceil(last / bpb - EPS));
    if (!covered.length) {
      return yield* fail(`there is no clip on track ${input.track} in ${barsText(fromBar, toBar)}; automation goes on the clips it plays over, so place a pattern there first`);
    }
    const gaps = barsWithoutClips(track.clips, fromBar, toBar);
    const what = `CC ${input.cc}${input.label ? ` (${input.label})` : ''}`;
    const ramp = points.length === 1 ? `${points[0].value} at ${position(first, bpb)}` : `${points[0].value} → ${points.at(-1)!.value} from ${position(first, bpb)} to ${position(last, bpb)}`;
    return `Track ${input.track}, ${what}: ${ramp}, on ${covered.join(' and ')}.${gaps.length ? ` ${gaps.join(', ')} ${gaps.length > 1 ? 'have' : 'has'} no clip, so nothing there.` : ''}`;
  });

function barsWithoutClips(clips: readonly Clip[], from: number, to: number): string[] {
  const empty: number[] = [];
  for (let bar = from; bar <= to; bar++) if (!clips.some((c) => bar >= c.bar && bar < c.bar + c.bars)) empty.push(bar);
  const ranges: string[] = [];
  for (let i = 0; i < empty.length; ) {
    let j = i;
    while (j + 1 < empty.length && empty[j + 1] === empty[j] + 1) j++;
    ranges.push(barsText(empty[i], empty[j]));
    i = j + 1;
  }
  return ranges;
}

const round = (x: number) => Math.round(x * 1e6) / 1e6;

/** Remove automation on a track: of one CC or all, in a range of bars or everywhere. */
export const clearAutomation = (
  song: SongDraft,
  input: { track: number; cc?: number | undefined; fromBar?: number | undefined; toBar?: number | undefined },
) =>
  Effect.map(findTrack(song, input.track), (track) => {
    const bpb = beatsPerBar(song);
    const from = input.fromBar === undefined ? -Infinity : (input.fromBar - 1) * bpb;
    const to = input.toBar === undefined ? Infinity : input.toBar * bpb;
    let removed = 0;
    for (const clip of track.clips) {
      if (!clip.automation) continue;
      const { start } = span(clip, bpb);
      for (const lane of clip.automation) {
        if (input.cc !== undefined && lane.cc !== input.cc) continue;
        const before = lane.points.length;
        lane.points = lane.points.filter((p) => p.beat + start < from - EPS || p.beat + start >= to - EPS);
        removed += before - lane.points.length;
      }
      clip.automation = clip.automation.filter((l) => l.points.length);
      if (!clip.automation.length) delete clip.automation;
    }
    return removed ? `Removed ${removed} automation point${removed > 1 ? 's' : ''} from track ${input.track}.` : `Track ${input.track} has no automation there.`;
  });

/** Move the clip playing at `bar` on a track (to another bar, track or length), automation and all. */
export const moveClip = (
  song: SongDraft,
  input: { track: number; bar: number; toBar?: number | undefined; toTrack?: number | undefined; bars?: number | undefined },
) =>
  Effect.gen(function* () {
    const track = yield* findTrack(song, input.track);
    const clip = track.clips.find((c) => input.bar >= c.bar && input.bar < c.bar + c.bars);
    if (!clip) return yield* fail(`nothing plays on track ${input.track} at bar ${input.bar}`);
    const target = yield* findTrack(song, input.toTrack ?? input.track);
    const moved: Clip = { ...clip, bar: input.toBar ?? clip.bar, bars: input.bars ?? clip.bars };
    track.clips = track.clips.filter((c) => c !== clip);
    // Like placing a pattern: what the moved clip lands on is replaced.
    const end = moved.bar + moved.bars;
    target.clips = target.clips.filter((c) => c.bar + c.bars <= moved.bar || c.bar >= end);
    target.clips.push(moved);
    target.clips.sort((a, b) => a.bar - b.bar);
    const lanes = moved.automation?.length ? `, with its automation (${moved.automation.map(laneName).join(', ')})` : '';
    return `Moved ${moved.pattern} to track ${target.number} at ${barsText(moved.bar, moved.bar + moved.bars - 1)}${lanes}.`;
  });

export const laneName = (lane: { readonly cc: number; readonly label?: string | undefined }) => (lane.label ? `${lane.label} (CC ${lane.cc})` : `CC ${lane.cc}`);

/** Every lane on a track (or all tracks), in song bars, for the model. */
export function describeAutomation(song: Song | SongDraft, trackNumber?: number): string {
  const bpb = beatsPerBar(song);
  const lines: string[] = [];
  for (const track of song.tracks) {
    if (trackNumber !== undefined && track.number !== trackNumber) continue;
    for (const clip of track.clips) {
      const start = (clip.bar - 1) * bpb;
      for (const lane of clip.automation ?? []) {
        const pts = lane.points.map((p) => `${p.value} at ${position(start + p.beat, bpb)}`).join(' → ');
        lines.push(`track ${track.number} · ${clip.pattern} at ${barsText(clip.bar, clip.bar + clip.bars - 1)} · ${laneName(lane)}: ${pts}`);
      }
    }
  }
  return lines.join('\n') || (trackNumber === undefined ? 'No automation.' : `Track ${trackNumber} has no automation.`);
}
