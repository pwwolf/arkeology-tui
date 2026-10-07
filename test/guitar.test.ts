import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Effect } from 'effect';
import { chordShape, shapeName, shapePitches, strum } from '../src/guitar.ts';
import { pitchName } from '../src/song.ts';

const shape = (symbol: string, capo = 0) => shapeName(Effect.runSync(chordShape(symbol, undefined, capo)));
const run = (input: Parameters<typeof strum>[0], bpm = 120) => Effect.runSync(strum(input, bpm));

test('shapes a guitarist plays: open chords, barres, slash chords', () => {
  const expected: Record<string, string> = {
    C: 'x32010', G: '320003', D: 'xx0232', A: 'x02220', E: '022100', Am: 'x02210', Em: '022000', Dm: 'xx0231',
    F: '133211', Bm: 'x24432', 'F#m': '244222', Bb: 'x13331', Ab: '466544', 'C#m': 'x46654', B: 'x24442',
    C7: 'x32310', Cmaj7: 'x32000', Dsus4: 'xx0233', 'C/E': '032010', 'G/B': 'x20003',
  };
  for (const [symbol, frets] of Object.entries(expected)) assert.equal(shape(symbol), frets, symbol);
  assert.deepEqual(shapePitches([null, 3, 2, 0, 1, 0]).map(pitchName), ['C3', 'E3', 'G3', 'C4', 'E4']);
});

test('with a capo, shapes are chosen above it and sound where written', () => {
  // A C with a capo at 3: the open A shape (x02220 above the capo) sounds C.
  assert.equal(shape('C', 3), 'x02220');
  assert.deepEqual(shapePitches([null, 0, 2, 2, 2, 0], 3).map((p) => p % 12), [0, 7, 0, 4, 7]);
});

test('a downstroke sweeps low to high, an upstroke catches the top strings high to low', () => {
  // One bar of C at 120 bpm, folk pattern D.DU.UDU, no humanizing: medium downstrokes take 30 ms (0.06 beats).
  const { notes, shapes } = run({ chords: [{ symbol: 'C', beats: 4 }], humanize: 0 });
  assert.deepEqual(shapes, ['C x32010']);
  const at = (from: number, to: number) => notes.filter((n) => n.start >= from && n.start < to);
  const first = at(0, 0.5);
  assert.deepEqual(first.map((n) => [pitchName(n.pitch), n.start]), [['C3', 0], ['E3', 0.015], ['G3', 0.03], ['C4', 0.045], ['E4', 0.06]]);
  // The bar's downbeat is the loudest stroke; each later string a little softer.
  assert.deepEqual(first.map((n) => n.velocity), [94, 92, 90, 88, 86]);
  // The upstroke at beat 1.5: top four strings, high E first, quicker and softer.
  const up = at(1.5, 2).sort((a, b) => a.start - b.start);
  assert.deepEqual(up.map((n) => pitchName(n.pitch)), ['E4', 'C4', 'G3', 'E3']);
  assert.ok(up.every((n) => n.velocity < 70));
});

test('strings ring until struck again, and stop when the chord changes', () => {
  const { notes } = run({ chords: [{ symbol: 'C', beats: 2 }, { symbol: 'Am', beats: 2 }], pattern: 'D.U.', stepBeats: 0.5, humanize: 0 });
  // C's bass string (C3) isn't caught by the upstroke at 1: it rings until the change at beat 2.
  const c3 = notes.find((n) => pitchName(n.pitch) === 'C3' && n.start === 0)!;
  assert.equal(c3.duration, 2);
  // The high E, struck by the downstroke at 0, stops where the upstroke at 1 strikes it again.
  const e4 = notes.filter((n) => pitchName(n.pitch) === 'E4').sort((a, b) => a.start - b.start);
  assert.ok(Math.abs(e4[0].start + e4[0].duration - e4[1].start) < 1e-6, 'the first E4 ends where it is struck again');
  // Am's shape starts at 2.
  assert.ok(notes.some((n) => pitchName(n.pitch) === 'A2' && n.start >= 2));
});

test('ghost strums are muted and short; choked strokes are short', () => {
  const { notes } = run({ chords: [{ symbol: 'G', beats: 2 }], pattern: 'x.d.', humanize: 0 });
  const ghost = notes.filter((n) => n.start < 0.5);
  assert.ok(ghost.every((n) => n.velocity < 40 && n.duration <= 0.06 + 1e-9));
  const choked = notes.filter((n) => n.start >= 1 && n.start < 1.5);
  assert.ok(choked.length === 6 && choked.every((n) => n.duration <= 0.2 + 1e-9));
});

test('the same strum comes out the same every time', () => {
  const input = { chords: [{ symbol: 'Em', beats: 4 }, { symbol: 'C', beats: 4 }], pattern: 'folk-ghost' };
  assert.deepEqual(run(input), run(input));
  // ...and humanized, it isn't machine-tight.
  assert.ok(run(input).notes.some((n) => (n.start * 1000) % 15 > 1));
});

test('a step that is not a stroke is explained', () => {
  assert.throws(() => run({ chords: [{ symbol: 'C', beats: 4 }], pattern: 'D.Q.' }), /"Q" is not a strum step/);
});
