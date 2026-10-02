// The metronome shown while playing: a pendulum that reaches each end of its
// swing exactly on a beat, as a real metronome's arm does, and a light for
// each beat of the bar. Pure: given where the playhead is, what to draw.

export interface Metronome {
  /** The swing, e.g. "▕   ●       ▏": the bob's place on a track of `width` cells. */
  readonly pendulum: string;
  /** Where the bob is, 0 to width-1. */
  readonly bob: number;
  /** The beat of the bar, from 0. */
  readonly beat: number;
  readonly beatsPerBar: number;
  /** Just after a tick: the bob flashes. */
  readonly tick: boolean;
  /** "bar 5 beat 2", counting from 1. */
  readonly position: string;
}

/** How long a tick flashes, in beats. */
const FLASH = 0.15;

/**
 * `beat` counts beats from the start of the song (or the looping pattern).
 * The arm swings left to right on one beat and back on the next: at whole
 * beats it is at an end, at half beats in the middle, moving fastest there.
 */
export function metronome(beat: number, beatsPerBar: number, width = 15): Metronome {
  const swing = -Math.cos(Math.PI * beat); // -1 left on even beats, +1 right on odd ones
  const bob = Math.round(((swing + 1) / 2) * (width - 1));
  const track = Array.from({ length: width }, (_, i) => (i === bob ? '●' : ' ')).join('');
  const whole = Math.floor(beat + 1e-9);
  const inBar = ((whole % beatsPerBar) + beatsPerBar) % beatsPerBar;
  return {
    pendulum: `▕${track}▏`,
    bob,
    beat: inBar,
    beatsPerBar,
    tick: beat - whole < FLASH,
    position: `bar ${Math.floor(whole / beatsPerBar) + 1} beat ${inBar + 1}`,
  };
}
