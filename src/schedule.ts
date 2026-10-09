// Which clicks fall due in a window of time, for the clock thread to hand to
// the speaker thread ahead of time. No imports: the clock thread loads it, and
// a slow-loading thread can be torn down mid-load.
//
// The clock thread knows where its timeline is (`pos`) at an absolute beat
// (`lastAbs`); from that, every event's next occurrences follow, wrapping at
// the timeline's length when it loops.

export interface Timeline {
  /** Absolute beat the clock has processed up to, and the timeline position there. */
  readonly lastAbs: number;
  readonly pos: number;
  readonly length: number;
  readonly loop: boolean;
}

export interface Due {
  /** Absolute beat it sounds at. */
  readonly abs: number;
  /** The downbeat of a bar: a louder, higher click. */
  readonly accent: boolean;
}

interface ClickLike {
  readonly beat: number;
  readonly out: string;
  readonly data: readonly number[];
  readonly click?: boolean;
}

/**
 * The clicks for `dest` sounding at absolute beats in [from, to), in order.
 * `to - from` is the lookahead, a fraction of a beat to a few beats, so only a
 * couple of loop passes are ever walked.
 */
export function clicksDue(events: readonly ClickLike[], t: Timeline, from: number, to: number, dest: string): Due[] {
  const clicks = events.filter((e) => e.click && e.out === dest);
  if (!clicks.length || to <= from) return [];
  // The absolute beat of the timeline's start in the current pass.
  let passStart = t.lastAbs - t.pos;
  const out: Due[] = [];
  for (let pass = 0; passStart < to; pass++) {
    for (const e of clicks) {
      const abs = passStart + e.beat;
      if (abs >= from - 1e-9 && abs < to - 1e-9) out.push({ abs, accent: (e.data[2] ?? 0) >= 100 });
    }
    if (!t.loop || t.length <= 0) break;
    passStart += t.length;
    // A guard: a timeline far shorter than the window would otherwise walk many passes.
    if (pass > 64) break;
  }
  return out.sort((a, b) => a.abs - b.abs);
}

/** The output name of clicks that play through the computer's speakers, not to a MIDI port. */
export const SPEAKERS = '@speakers';
