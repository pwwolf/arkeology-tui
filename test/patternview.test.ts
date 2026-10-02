import assert from 'node:assert/strict';
import { test } from 'node:test';
import { patternSummary, patternUsage, roll } from '../src/patternview.ts';
import { emptySong } from '../src/song.ts';

const note = (pitch: number, start: number, duration: number, velocity = 90) => ({ pitch, start, duration, velocity });

test('where a pattern is used', () => {
  const song = emptySong();
  song.tracks.push(
    { number: 1, name: 'Pad', program: 89, channel: 1, clips: [{ pattern: 'p1', bar: 1, bars: 8 }, { pattern: 'p1', bar: 17, bars: 1 }] },
    { number: 2, name: 'Bass', program: 38, channel: 2, clips: [{ pattern: 'p1', bar: 5, bars: 1 }] },
  );
  song.patterns.push({ id: 'p1', name: 'chords', lengthBeats: 8, notes: [note(60, 0, 1)] }, { id: 'p2', name: 'x', lengthBeats: 3, notes: [] });
  assert.equal(patternUsage(song, 'p1'), 'track 1: bars 1-8, 17; track 2: bar 5');
  assert.equal(patternUsage(song, 'p2'), 'unused');
  assert.equal(patternSummary(song, song.patterns[0]), '2 bars · 1 note · track 1: bars 1-8, 17; track 2: bar 5');
  assert.equal(patternSummary(song, song.patterns[1]), '3 beats · 0 notes · unused');
});

test('a melody as a piano roll in 16ths, every pitch in its range', () => {
  const p = { id: 'p1', name: 'm', lengthBeats: 4, notes: [note(64, 0, 1), note(62, 1, 0.5), note(60, 2, 2)] };
  assert.deepEqual(roll(p, false, 80), {
    labels: ['E4', 'D#4', 'D4', 'C#4', 'C4'],
    rows: ['█───············', '················', '····█─··········', '················', '········█───────'],
    stepBeats: 0.25,
  });
});

test('a long pattern zooms out to fit, with bar lines', () => {
  const p = { id: 'p1', name: 'm', lengthBeats: 16, notes: [note(60, 0, 4), note(60, 8, 1)] };
  const r = roll(p, false, 30);
  assert.equal(r.stepBeats, 1);
  assert.deepEqual(r.rows, ['█───|····|█···|····']);
});

test('drums: a row per drum used, hits with accents and ghosts', () => {
  const p = { id: 'p1', name: 'beat', lengthBeats: 4, notes: [note(36, 0, 0.25), note(36, 2, 0.25), note(38, 1, 0.25, 127), note(42, 0.5, 0.25, 60)] };
  const r = roll(p, true, 80);
  assert.deepEqual(r.labels, ['closed-hat', 'snare', 'kick']);
  assert.deepEqual(r.rows, ['··o·············', '····X···········', 'x·······x·······']);
});
