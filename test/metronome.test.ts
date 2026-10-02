import assert from 'node:assert/strict';
import { test } from 'node:test';
import { metronome } from '../src/metronome.ts';

test('the arm is at an end on every beat, alternating, and in the middle half way', () => {
  assert.equal(metronome(0, 4, 5).pendulum, '▕●    ▏');
  assert.equal(metronome(0.5, 4, 5).pendulum, '▕  ●  ▏');
  assert.equal(metronome(1, 4, 5).pendulum, '▕    ●▏');
  assert.equal(metronome(2, 4, 5).pendulum, '▕●    ▏');
});

test('the beat of the bar, the tick flash, and the position', () => {
  const m = metronome(17.05, 4);
  assert.equal(m.beat, 1);
  assert.equal(m.tick, true);
  assert.equal(m.position, 'bar 5 beat 2');
  assert.equal(metronome(17.5, 4).tick, false);
  assert.equal(metronome(12, 3).position, 'bar 5 beat 1');
});
