import assert from 'node:assert/strict';
import { test } from 'node:test';
import { drumRows, grid, melodicRows, move, nextRow, noteAt, remove, resize, revoice, scrollTo, toggle } from '../src/editor.ts';

const g = grid(4, 0.25); // one bar of 16ths
const n = (pitch: number, start: number, duration = 0.25, velocity = 90) => ({ pitch, start, duration, velocity });

test('enter adds a note at the cursor, and removes it again', () => {
  const added = toggle([], { step: 4, pitch: 60 }, g, 2, 90);
  assert.deepEqual(added.notes, [n(60, 1, 0.5)]);
  assert.equal(added.did, 'added C4');
  assert.deepEqual(toggle(added.notes, { step: 4, pitch: 60 }, g, 2, 90).notes, []);
});

test('the note at the cursor: starting there, or sounding through it', () => {
  const notes = [n(60, 0, 2), n(62, 1)];
  assert.equal(noteAt(notes, { step: 0, pitch: 60 }, g), notes[0]);
  assert.equal(noteAt(notes, { step: 6, pitch: 60 }, g), notes[0]);
  assert.equal(noteAt(notes, { step: 9, pitch: 60 }, g), undefined);
  // Enter inside a long note adds a new one there rather than deleting the long one.
  assert.equal(toggle(notes, { step: 6, pitch: 60 }, g, 1, 90).notes.length, 3);
  // Backspace removes whatever sounds there.
  assert.deepEqual(remove(notes, { step: 6, pitch: 60 }, g).notes, [n(62, 1)]);
});

test('a humanized note belongs to its nearest step and keeps its timing', () => {
  const early = n(64, 0.99);
  assert.equal(noteAt([early], { step: 4, pitch: 64 }, g), early);
  assert.equal(revoice([early], { step: 4, pitch: 64 }, g, 10).notes[0].start, 0.99);
});

test('lengths change a step at a time, within the pattern', () => {
  const notes = [n(60, 3.5, 0.25)];
  const longer = resize(notes, { step: 14, pitch: 60 }, g, 1);
  assert.equal(longer.notes[0].duration, 0.5);
  assert.equal(resize(longer.notes, { step: 14, pitch: 60 }, g, 1).notes[0].duration, 0.5, 'stops at the end of the pattern');
  assert.equal(resize(notes, { step: 14, pitch: 60 }, g, -1).notes[0].duration, 0.25, 'never shorter than a step');
});

test('velocity in steps of 10, kept to 1-127', () => {
  assert.equal(revoice([n(60, 0, 0.25, 120)], { step: 0, pitch: 60 }, g, 10).notes[0].velocity, 127);
  assert.equal(revoice([n(60, 0, 0.25, 5)], { step: 0, pitch: 60 }, g, -10).notes[0].velocity, 1);
});

test('moving a note takes the cursor along, and stops at the edges', () => {
  const moved = move([n(60, 0)], { step: 0, pitch: 60 }, g, 1, 2);
  assert.deepEqual(moved.notes, [n(62, 0.25)]);
  assert.deepEqual(moved.cursor, { step: 1, pitch: 62 });
  assert.equal(move([n(60, 0)], { step: 0, pitch: 60 }, g, -1, 0).did, "can't move further");
});

test('drum rows: the common kit plus what the pattern uses; drums move between rows', () => {
  const rows = drumRows([n(56, 0)]); // a cowbell
  assert.ok(rows.includes(56) && rows.includes(36) && rows.includes(42));
  assert.equal(nextRow(rows, 36, 1), rows[rows.indexOf(36) - 1]);
  const moved = move([n(36, 0)], { step: 0, pitch: 36 }, g, 0, 1, true);
  assert.equal(moved.notes[0].pitch, rows[rows.indexOf(36) - 1]);
});

test('melodic rows span the notes with a margin, around middle C when empty', () => {
  assert.deepEqual(melodicRows([n(60, 0), n(64, 1)], 62).slice(0, 2), [66, 65]);
  assert.equal(melodicRows([n(60, 0), n(64, 1)], 62).at(-1), 58);
  const empty = melodicRows([], 60);
  assert.equal(empty[0], 74);
  assert.equal(empty.at(-1), 46);
});

test('scrolling keeps the cursor in view', () => {
  assert.equal(scrollTo(0, 10, 15, 64), 6);
  assert.equal(scrollTo(20, 10, 15, 64), 15);
  assert.equal(scrollTo(0, 10, 3, 64), 0);
  assert.equal(scrollTo(60, 10, 63, 64), 54);
});
