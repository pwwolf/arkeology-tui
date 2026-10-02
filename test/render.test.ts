import assert from 'node:assert/strict';
import { test } from 'node:test';
import { outputsOf, renderPattern, renderSong } from '../src/render.ts';
import { emptySong, type SongDraft } from '../src/song.ts';

function song(): SongDraft {
  const s = emptySong();
  s.tracks.push({ number: 1, name: 'Pad', program: 89, channel: 2, clips: [{ pattern: 'p1', bar: 2, bars: 2 }] });
  s.patterns.push({
    id: 'p1',
    name: 'two notes',
    lengthBeats: 4,
    notes: [
      { pitch: 60, start: 0, duration: 1, velocity: 90 },
      { pitch: 64, start: 3, duration: 2, velocity: 80 },
    ],
  });
  return s;
}

const notes = (r: ReturnType<typeof renderSong>) => r.events.filter((e) => e.duration !== undefined).map((e) => [e.beat, e.data[1], e.duration]);

test('the whole song: program first, the clip looped over its two bars, notes cut at the clip end', () => {
  const r = renderSong(song(), { fromBar: 1 }, 'synth');
  assert.equal(r.length, 12);
  assert.deepEqual(r.events[0], { beat: 0, out: 'synth', data: [0xc1, 89] });
  assert.deepEqual(notes(r), [
    [4, 60, 1],
    [7, 64, 2],
    [8, 60, 1],
    [11, 64, 1],
  ]);
});

test('a range starts at beat 0 and stops at its last bar', () => {
  const r = renderSong(song(), { fromBar: 3, toBar: 3 }, 'synth');
  assert.equal(r.length, 4);
  assert.deepEqual(notes(r), [
    [0, 60, 1],
    [3, 64, 1],
  ]);
});

test('nothing placed: nothing to play', () => {
  assert.deepEqual(renderSong(emptySong(), { fromBar: 1 }, 'synth'), { events: [], length: 0 });
});

test("a track with its own port plays there; the others play to the default", () => {
  const s = song();
  s.tracks.push({ number: 2, name: 'Bass', program: 38, channel: 3, port: 'microfreak', clips: [{ pattern: 'p1', bar: 1, bars: 1 }] });
  const r = renderSong(s, { fromBar: 1 }, 'fluidsynth');
  assert.deepEqual(r.events.slice(0, 2).map((e) => [e.out, e.data[0]]), [['fluidsynth', 0xc1], ['microfreak', 0xc2]]);
  assert.ok(r.events.filter((e) => e.data[0] === 0x92).every((e) => e.out === 'microfreak'));
  assert.deepEqual(outputsOf(s, 'fluidsynth'), ['fluidsynth', 'microfreak']);
});

test('one pattern on its own, on the sound of the track that plays it', () => {
  const r = renderPattern(song(), 'p1', 'synth');
  assert.equal(r.length, 4);
  assert.deepEqual(r.events.map((e) => [e.beat, e.data[0], e.data[1], e.duration]), [
    [0, 0xc1, 89, undefined],
    [0, 0x91, 60, 1],
    // Held past the end of the pattern: cut where it loops.
    [3, 0x91, 64, 1],
  ]);
  assert.deepEqual(renderPattern(song(), 'nope', 'synth'), { events: [], length: 0 });
});
