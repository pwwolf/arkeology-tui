// What sounds during a recording's count-in. On its own, with no imports, so
// the MIDI clock thread can use it without loading the rest of ark-tui: a
// slow-starting thread can be torn down while it is still loading the native
// MIDI library, which crashes the process.

import type { RenderEvent } from './render.ts';

/**
 * Whether an event sounds at absolute beat `at` when a take's capture starts
 * at `captureStart`: during the count-in only the click (and the program
 * changes and controllers that set up the sound) play, not the pattern's notes.
 */
export function soundsDuringCountIn(event: RenderEvent, at: number, captureStart: number | undefined): boolean {
  if (captureStart === undefined || at >= captureStart - 1e-9) return true;
  return event.click === true || (event.data[0] & 0xf0) !== 0x90;
}
