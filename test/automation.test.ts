import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Effect } from 'effect';
import { clearAutomation, describeAutomation, moveClip, setAutomation, valueAt } from '../src/automation.ts';
import { emptySong, type SongDraft } from '../src/song.ts';

/** Track 2: p2 in bars 1-3, p3 in bars 4-5, nothing in bar 6, p2 again in bars 7-8. */
function song(): SongDraft {
  const s = emptySong();
  s.tracks.push({
    number: 2,
    name: 'Bass',
    program: 38,
    channel: 2,
    clips: [
      { pattern: 'p2', bar: 1, bars: 3 },
      { pattern: 'p3', bar: 4, bars: 2 },
      { pattern: 'p2', bar: 7, bars: 2 },
    ],
  });
  return s;
}
const run = <A>(e: Effect.Effect<A, unknown>) => Effect.runSync(e);
const lanes = (s: SongDraft) => s.tracks[0].clips.map((c) => c.automation?.map((l) => l.points.map((p) => [p.beat, p.value])) ?? null);

test('a ramp across clips is split between them, each part timed from its clip', () => {
  const s = song();
  const text = run(setAutomation(s, { track: 2, cc: 21, label: 'resonance', points: [{ bar: 2, value: 64 }, { bar: 7, value: 127 }] }));
  assert.equal(
    text,
    'Track 2, CC 21 (resonance): 64 → 127 from bar 2 to bar 7, on p2 at bars 1-3 and p3 at bars 4-5 and p2 at bars 7-8. bar 6 has no clip, so nothing there.',
  );
  // 64 at beat 4 rising to 127 at beat 24: 3.15 a beat, so 89.2 where p2 ends (beat 12) and 114.4 where p3 ends (beat 20).
  assert.deepEqual(lanes(s), [[[[4, 64], [12, 89]]], [[[0, 89], [8, 114]]], [[[0, 127]]]]);
  assert.equal(s.tracks[0].clips[0].automation![0].label, 'resonance');
});

test('automating a stretch again replaces only that stretch', () => {
  const s = song();
  run(setAutomation(s, { track: 2, cc: 21, points: [{ bar: 1, value: 0 }, { bar: 4, value: 120 }] }));
  run(setAutomation(s, { track: 2, cc: 21, points: [{ bar: 2, value: 10 }, { bar: 2, beat: 3, value: 90 }] }));
  assert.deepEqual(lanes(s)[0], [[[0, 0], [4, 10], [6, 90], [12, 120]]]);
});

test('a clip keeps its automation when it moves', () => {
  const s = song();
  run(setAutomation(s, { track: 2, cc: 74, label: 'cutoff', points: [{ bar: 4, value: 20 }, { bar: 5, beat: 3, value: 100 }] }));
  assert.equal(run(moveClip(s, { track: 2, bar: 4, toBar: 10 })), 'Moved p3 to track 2 at bars 10-11, with its automation (cutoff (CC 74)).');
  const moved = s.tracks[0].clips.find((c) => c.bar === 10)!;
  assert.deepEqual(moved.automation![0].points, [{ beat: 0, value: 20 }, { beat: 6, value: 100 }]);
  assert.equal(describeAutomation(s), 'track 2 · p3 at bars 10-11 · cutoff (CC 74): 20 at bar 10 → 100 at bar 11 beat 3');
});

test('no clip there: nothing to automate', () => {
  assert.throws(() => run(setAutomation(song(), { track: 2, cc: 21, points: [{ bar: 6, value: 1 }] })), /no clip on track 2 in bar 6/);
});

test('clearing a range, then everything', () => {
  const s = song();
  run(setAutomation(s, { track: 2, cc: 21, points: [{ bar: 1, value: 0 }, { bar: 4, value: 120 }] }));
  // p2's part has points at beat 0 (bar 1) and beat 12 (the start of bar 4).
  assert.equal(run(clearAutomation(s, { track: 2, fromBar: 1, toBar: 1 })), 'Removed 1 automation point from track 2.');
  assert.deepEqual(lanes(s)[0], [[[12, 120]]]);
  run(clearAutomation(s, { track: 2 }));
  assert.equal(s.tracks[0].clips[0].automation, undefined);
});

test('values between points', () => {
  const pts = [{ beat: 4, value: 64 }, { beat: 8, value: 128 }];
  assert.equal(valueAt(pts, 0), 64);
  assert.equal(valueAt(pts, 6), 96);
  assert.equal(valueAt(pts, 99), 128);
});
