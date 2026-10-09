import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeClick, overdub, parseClickArgs, parseRecordArgs, Take } from '../src/recorder.ts';

const on = (pitch: number, velocity = 100) => [0x90, pitch, velocity];
const off = (pitch: number) => [0x80, pitch, 64];
const pedal = (down: boolean) => [0xb0, 64, down ? 127 : 0];

test('notes from note-on to note-off, at their place in the loop', () => {
  const take = new Take({ length: 4 });
  take.add(on(60), 0.5);
  take.add(off(60), 1.5);
  // The second pass: beat 5 is beat 1 of the pattern.
  take.add(on(64, 80), 5);
  take.add(off(64), 5.25);
  assert.deepEqual(take.collect(), [
    { pitch: 60, start: 0.5, duration: 1, velocity: 100 },
    { pitch: 64, start: 1, duration: 0.25, velocity: 80 },
  ]);
  assert.deepEqual(take.collect(), [], 'collected notes are only given once');
});

test('note-on with velocity 0 is a note-off', () => {
  const take = new Take({ length: 4 });
  take.add(on(60), 1);
  take.add([0x90, 60, 0], 2);
  assert.deepEqual(take.collect(), [{ pitch: 60, start: 1, duration: 1, velocity: 100 }]);
});

test('a note held across the loop end keeps its whole length', () => {
  const take = new Take({ length: 4 });
  take.add(on(48), 3);
  take.add(off(48), 5);
  assert.deepEqual(take.collect(), [{ pitch: 48, start: 3, duration: 2, velocity: 100 }]);
});

test('the sustain pedal holds released notes until it lifts', () => {
  const take = new Take({ length: 8 });
  take.add(pedal(true), 0);
  take.add(on(60), 0.5);
  take.add(off(60), 1);
  take.add(on(64), 2);
  take.add(off(64), 2.5);
  assert.deepEqual(take.collect(), []);
  take.add(pedal(false), 4);
  assert.deepEqual(
    take.collect().map((n) => [n.pitch, n.start, n.duration]),
    [
      [60, 0.5, 3.5],
      [64, 2, 2],
    ],
  );
});

test('a key struck again under the pedal ends the earlier note', () => {
  const take = new Take({ length: 8 });
  take.add(pedal(true), 0);
  take.add(on(60), 0);
  take.add(off(60), 0.5);
  take.add(on(60), 1);
  assert.deepEqual(take.collect().map((n) => [n.start, n.duration]), [[0, 1]]);
});

test('a downbeat hit a little early lands on it, at the start and at each loop', () => {
  const take = new Take({ length: 4 });
  take.add(on(36), -0.03);
  take.add(off(36), 0.2);
  take.add(on(38), 3.98);
  take.add(off(38), 4.2);
  assert.deepEqual(take.collect().map((n) => [n.pitch, n.start]), [
    [36, 0],
    [38, 0],
  ]);
});

test('notes still held at stop end there', () => {
  const take = new Take({ length: 4 });
  take.add(on(60), 1);
  take.add(on(67), 2);
  assert.deepEqual(take.finish(3).map((n) => [n.pitch, n.duration]), [
    [60, 2],
    [67, 1],
  ]);
});

test('quantizing snaps starts to the grid, wrapping at the end', () => {
  const take = new Take({ length: 4, quantize: 0.25 });
  take.add(on(60), 1.11);
  take.add(off(60), 1.4);
  take.add(on(62), 3.9);
  take.add(off(62), 3.95);
  assert.deepEqual(take.collect().map((n) => [n.start, n.duration]), [
    [1, 0.29],
    [0, 0.25],
  ]);
});

test('overdub adds a take to what is there, skipping exact repeats', () => {
  const there = [{ pitch: 60, start: 0, duration: 1, velocity: 90 }];
  const played = [
    { pitch: 60, start: 0, duration: 0.5, velocity: 100 },
    { pitch: 64, start: 1, duration: 1, velocity: 100 },
  ];
  assert.deepEqual(overdub(there, played), [there[0], played[1]]);
});

test('reading /record: an existing pattern, or a new one with its length, track and name', () => {
  assert.deepEqual(parseRecordArgs('p3'), { fresh: false, ref: 'p3' });
  assert.deepEqual(parseRecordArgs('bass groove q16'), { fresh: false, ref: 'bass groove', quantize: 0.25 });
  assert.deepEqual(parseRecordArgs('new'), { fresh: true });
  assert.deepEqual(parseRecordArgs('new 2 bars track 3'), { fresh: true, bars: 2, track: 3 });
  assert.deepEqual(parseRecordArgs('new 4bars track 2 "verse riff" q8'), { fresh: true, bars: 4, track: 2, name: 'verse riff', quantize: 0.5 });
  assert.deepEqual(parseRecordArgs('new 1 bar chorus hook'), { fresh: true, bars: 1, name: 'chorus hook' });
  assert.deepEqual(parseRecordArgs(''), { fresh: false });
});

test('reading /click', () => {
  assert.deepEqual(parseClickArgs(''), {});
  assert.deepEqual(parseClickArgs('off'), { when: 'off' });
  assert.deepEqual(parseClickArgs('speakers offset -12'), { to: 'speakers', offset: -12 });
  assert.deepEqual(parseClickArgs('midi'), { to: 'midi' });
  // A channel or an output means MIDI.
  assert.deepEqual(parseClickArgs('always 10 arkeology synth'), { when: 'always', channel: 10, to: 'midi', port: 'arkeology synth' });
  assert.deepEqual(parseClickArgs('track'), { port: '', to: 'midi' });
});

test('describing the click', () => {
  assert.equal(describeClick({ when: 'record', channel: 10 }), "Click on while recording, through the computer's speakers.");
  assert.equal(describeClick({ when: 'always', to: 'speakers', channel: 10, offset: 8 }), "Click always on, through the computer's speakers, 8 ms later.");
  assert.equal(describeClick({ when: 'record', to: 'midi', channel: 10, port: 'ark' }), 'Click on while recording: a rim on channel 10 of the output matching "ark".');
});
