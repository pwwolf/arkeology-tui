import assert from 'node:assert/strict';
import { test } from 'node:test';
import { barWindow, clipLabel, columnOf, layout, ruler, runs } from '../src/arrangement.ts';

test('a short song gets wide bars, capped', () => {
  assert.deepEqual(layout(1, 8, 70), { from: 1, to: 8, barsPerCol: 1, colWidth: 8, cols: 8 });
  assert.deepEqual(layout(1, 24, 70), { from: 1, to: 24, barsPerCol: 1, colWidth: 2, cols: 24 });
});

test('a long song narrows to a character per bar, then several bars per character', () => {
  assert.deepEqual(layout(1, 64, 70), { from: 1, to: 64, barsPerCol: 1, colWidth: 1, cols: 64 });
  assert.deepEqual(layout(1, 200, 70), { from: 1, to: 200, barsPerCol: 3, colWidth: 1, cols: 67 });
  assert.equal(columnOf(layout(1, 200, 70), 200), 66);
});

test('bar numbers are spaced so they never touch', () => {
  assert.equal(ruler(layout(1, 8, 32)), '1   2   3   4   5   6   7   8   ');
  // One character per bar: every 4th bar, counting from 1.
  assert.equal(ruler(layout(1, 24, 24)), '1   5   9   13  17  21  ');
  // Three bars per character: every 16th bar.
  assert.equal(ruler(layout(1, 200, 70)).slice(0, 24), '1    17   33    49   65 ');
  // A zoomed view starts with its first bar.
  assert.equal(ruler(layout(17, 24, 32)), '17  18  19  20  21  22  23  24  ');
});

test('runs of the same clip, also across compressed columns', () => {
  const clips = [
    { pattern: 'p1', bar: 1, bars: 8 },
    { pattern: 'p2', bar: 9, bars: 4 },
  ];
  assert.deepEqual(
    runs(layout(1, 16, 16), clips).map((r) => [r.col, r.cols, r.clip?.pattern ?? null]),
    [
      [0, 8, 'p1'],
      [8, 4, 'p2'],
      [12, 4, null],
    ],
  );
  assert.deepEqual(
    runs(layout(1, 16, 4), clips).map((r) => [r.col, r.cols, r.clip?.pattern ?? null]),
    [
      [0, 2, 'p1'],
      [2, 1, 'p2'],
      [3, 1, null],
    ],
  );
});

test('clip labels: name when it fits, then the id, then a coloured block', () => {
  assert.equal(clipLabel(16, 'p1', 'pad chords'), 'p1 pad chords   ');
  assert.equal(clipLabel(6, 'p1', 'pad chords'), 'p1    ');
  assert.equal(clipLabel(3, 'p12', 'x'), 'p1 ');
  assert.equal(clipLabel(2, 'p1', 'x'), '  ');
});

test('a song too long for 2 bars a character scrolls, clamped to the song', () => {
  assert.deepEqual(barWindow(64, 70, 1), { from: 1, to: 64, scrolls: false });
  assert.deepEqual(barWindow(200, 70, 1), { from: 1, to: 140, scrolls: true });
  assert.deepEqual(barWindow(200, 70, 100), { from: 61, to: 200, scrolls: true });
  assert.deepEqual(barWindow(200, 70, -5), { from: 1, to: 140, scrolls: true });
});
