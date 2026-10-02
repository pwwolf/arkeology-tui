import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describePorts, missingOutputs } from '../src/ports.ts';
import { emptySong } from '../src/song.ts';

const song = () => {
  const s = emptySong();
  s.tracks.push(
    { number: 1, name: 'Pad', program: 89, channel: 1, clips: [] },
    { number: 2, name: 'Bass', program: 38, channel: 2, port: 'microfreak', clips: [] },
    { number: 3, name: 'Drums', program: 0, channel: 10, clips: [] },
    { number: 4, name: 'Lead', program: 80, channel: 4, port: 'evoke', clips: [] },
  );
  return s;
};

const state = {
  ports: ['FluidSynth virtual port (55383)', 'MicroFreak', 'IAC Driver Bus 1'],
  connected: { fluidsynth: 'FluidSynth virtual port (55383)', microfreak: 'MicroFreak', evoke: null },
};

test('every output, what plays to it, and what is missing', () => {
  assert.equal(
    describePorts(song(), 'fluidsynth', state),
    [
      'MIDI outputs:',
      '  FluidSynth virtual port (55383)  ← default, tracks 1, 3',
      '  MicroFreak  ← track 2',
      '  IAC Driver Bus 1',
      'Not connected: nothing matches "evoke", used by track 4.',
    ].join('\n'),
  );
  assert.deepEqual(missingOutputs(song(), 'fluidsynth', state), ['"evoke" (track 4)']);
});

test('no outputs at all', () => {
  assert.match(describePorts(emptySong(), 'fluidsynth', { ports: [], connected: { fluidsynth: null } }), /^There are no MIDI outputs/);
});
