import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clickWave, mixFrame } from '../src/clicksound.ts';
import { clicksDue } from '../src/schedule.ts';

const click = (beat: number, accent = false) => ({ beat, out: 'speakers', data: [0x99, 37, accent ? 120 : 72], click: true });
// One bar of 4 beats, looping: a click on every beat.
const bar = [click(0, true), click(1), click(2), click(3)];

test('clicks due in a window, across the loop wrap, each once', () => {
  // At absolute beat 10 the loop is at position 2 (it started 8 beats ago).
  const t = { lastAbs: 10, pos: 2, length: 4, loop: true };
  assert.deepEqual(clicksDue(bar, t, 10, 13.5, 'speakers'), [
    { abs: 10, accent: false },
    { abs: 11, accent: false },
    { abs: 12, accent: true },
    { abs: 13, accent: false },
  ]);
  // The next window starts where this one ended: nothing twice.
  assert.deepEqual(clicksDue(bar, t, 13.5, 14.2, 'speakers'), [{ abs: 14, accent: false }]);
});

test("a timeline that doesn't loop stops at its end; other destinations and notes are skipped", () => {
  const t = { lastAbs: 2, pos: 2, length: 4, loop: false };
  assert.deepEqual(clicksDue(bar, t, 2, 10, 'speakers').map((d) => d.abs), [2, 3]);
  const midi = { ...click(2), out: 'arkeology' };
  const note = { beat: 2, out: 'speakers', data: [0x90, 60, 90] };
  assert.deepEqual(clicksDue([midi, note], t, 0, 10, 'speakers'), []);
});

test('a click lands at its sample, even across frames', () => {
  const sr = 48000;
  const wave = clickWave(false, sr);
  // Starting 10 samples before the end of a 256-sample frame.
  const first = mixFrame(0, 256, [{ sample: 246, accent: false }], sr);
  assert.equal(first.frame[245], 0);
  assert.equal(first.frame[246], wave[0]);
  assert.equal(first.frame[255], wave[9]);
  assert.equal(first.pending.length, 1);
  const second = mixFrame(256, 256, first.pending, sr);
  assert.equal(second.frame[0], wave[10]);
  // Finished clicks drop out; later ones wait.
  const later = mixFrame(0, 256, [{ sample: 1000, accent: true }], sr);
  assert.ok(later.frame.every((x) => x === 0));
  assert.equal(later.pending.length, 1);
  assert.equal(mixFrame(5000, 256, [{ sample: 0, accent: false }], sr).pending.length, 0);
});

test('the downbeat click is higher and louder', () => {
  const peak = (w: Float32Array) => Math.max(...w.map(Math.abs));
  assert.ok(peak(clickWave(true, 48000)) > peak(clickWave(false, 48000)));
  assert.equal(clickWave(true, 48000).length, 1440);
});
