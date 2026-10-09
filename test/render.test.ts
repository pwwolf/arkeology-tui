import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clickEvents, clickSettings, outputsOf, renderPattern, renderSong, soundsDuringCountIn, SPEAKERS, withClick } from '../src/render.ts';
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

test("a clip's automation plays as CC messages, and every CC starts at its value there", () => {
  const s = song();
  // p1 on track 1 in bars 2-3; CC 21 rises 0 → 64 over bar 2's first 2 beats, then holds.
  s.tracks[0].clips[0].automation = [{ cc: 21, label: 'resonance', points: [{ beat: 0, value: 0 }, { beat: 2, value: 64 }] }];
  const r = renderSong(s, { fromBar: 1 }, 'synth');
  const ccs = r.events.filter((e) => (e.data[0] & 0xf0) === 0xb0);
  // Before the clip starts, the CC is set to where its automation begins.
  assert.deepEqual(ccs[0], { beat: 0, out: 'synth', data: [0xb1, 21, 0] });
  const ramp = ccs.slice(1).map((e) => [e.beat, e.data[2]]);
  assert.deepEqual(ramp[0], [4, 0]);
  assert.deepEqual(ramp.at(-1), [6, 64]);
  assert.equal(ramp.length, 33); // a step every 1/16 beat, each value different
  assert.ok(ramp.every(([, v], i) => i === 0 || v > ramp[i - 1][1]));
  // At the clip's first beat, the CC goes before the note.
  const at4 = r.events.filter((e) => e.beat === 4).map((e) => e.data[0] & 0xf0);
  assert.deepEqual(at4, [0xb0, 0x90]);

  // Played from bar 3 (beat 8), the CC is already at 64.
  const later = renderSong(s, { fromBar: 3 }, 'synth');
  assert.deepEqual(later.events.filter((e) => (e.data[0] & 0xf0) === 0xb0), [{ beat: 0, out: 'synth', data: [0xb1, 21, 64] }]);
});

test('a track without a program sends no program change, so the device keeps its sound', () => {
  const s = song();
  delete s.tracks[0].program;
  for (const r of [renderSong(s, { fromBar: 1 }, 'synth'), renderPattern(s, 'p1', 'synth')]) {
    assert.equal(r.events.filter((e) => (e.data[0] & 0xf0) === 0xc0).length, 0);
    assert.ok(r.events.some((e) => (e.data[0] & 0xf0) === 0x90));
  }
});

test('the click: a rim on every beat, louder on the bar, mixed into a render in time', () => {
  const s = song();
  const click = clickEvents(s, 8, 'synth', 10);
  assert.deepEqual(click.map((e) => [e.beat, e.data[0], e.data[1], e.data[2]]), [
    [0, 0x99, 37, 120], [1, 0x99, 37, 72], [2, 0x99, 37, 72], [3, 0x99, 37, 72],
    [4, 0x99, 37, 120], [5, 0x99, 37, 72], [6, 0x99, 37, 72], [7, 0x99, 37, 72],
  ]);
  // From bar 2 of the song: beats count from there, bars stay where they are.
  assert.deepEqual(clickEvents(s, 2, 'synth', 10, 3).map((e) => [e.beat, e.data[2]]), [[0, 72], [1, 120]]);
  const mixed = withClick(renderPattern(s, 'p1', 'synth'), clickEvents(s, 4, 'synth', 10));
  assert.equal(mixed.events[0].data[0], 0xc1, 'the program change still comes first');
  assert.ok(mixed.events.every((e, i) => i === 0 || e.beat >= mixed.events[i - 1].beat), 'in time order');
  // The speakers by default; MIDI when set so, or when the speakers can't play.
  assert.deepEqual(clickSettings(s, 'synth'), { when: 'record', channel: 10, out: SPEAKERS, wanted: 'speakers', offset: 0 });
  assert.equal(clickSettings(s, 'synth', false).out, 'synth');
  assert.equal(clickSettings({ ...s, click: { when: 'record', to: 'midi', channel: 10, port: 'ark' } }, 'synth').out, 'ark');
});

test("during a recording's count-in only the click sounds; the pattern waits for the downbeat", () => {
  const note = { beat: 0, out: 'synth', data: [0x90, 60, 90], duration: 1 };
  const click = { ...note, data: [0x99, 37, 72], click: true };
  const program = { beat: 0, out: 'synth', data: [0xc0, 5] };
  // Capture starts at absolute beat 4: before it, the count-in.
  assert.equal(soundsDuringCountIn(note, 3, 4), false);
  assert.equal(soundsDuringCountIn(click, 3, 4), true);
  assert.equal(soundsDuringCountIn(program, 3, 4), true);
  // From the downbeat on, everything; and when not recording, everything.
  assert.equal(soundsDuringCountIn(note, 4, 4), true);
  assert.equal(soundsDuringCountIn(note, 3, undefined), true);
});
