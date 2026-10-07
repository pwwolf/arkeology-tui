// The composing tools inside a real Harness, with a scripted model standing in
// for the LLM: the four requests from the design conversation, end to end.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { describePattern, emptySong, pitchName } from '../src/song.ts';
import { makeComposer, SongDoc } from '../src/tools.ts';

const context = BACKGROUND_CONTEXT;

async function open() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(makeComposer());
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  const root = await harness.root(context, { agent: { model: { provider: 'faux', modelId: 'faux-1' } } });
  /** One user turn: the model makes these tool calls, then answers. */
  const turn = async (text: string, calls: [string, Parameters<typeof fauxToolCall>[1]][], answer = 'Done.') => {
    faux.setResponses([
      ...calls.map(([name, args]) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' })),
      fauxAssistantMessage(answer),
    ]);
    const settled = await (await root.submit({ type: 'input', content: text }, context)).wait(context);
    assert.equal(settled.status, 'done', `turn "${text}" did not finish: ${JSON.stringify(settled)}`);
  };
  // The document is created by the first edit that commits.
  const song = async () => (await harness.snapshot(SongDoc, root.id, context)) ?? emptySong();
  const results = async () => {
    const page = await root.entries({}, 100, undefined, context);
    return [...page.items]
      .reverse()
      .flatMap((e) => (e.kind === 'pi.tool-result' && e.model?.[0]?.role === 'toolResult' ? [e.model[0]] : []))
      .map((m: any) => ({ error: m.isError as boolean, text: m.content.map((c: any) => c.text).join('') as string }));
  };
  return { harness, root, faux, turn, song, results };
}

test('assign a sound, write chords, assign and place the pattern', async () => {
  const { harness, turn, song, results } = await open();

  await turn('Assign track 1 to a synth pad', [
    ['find_sound', { query: 'pad' }],
    ['set_track', { track: 1, program: 89 }],
  ]);
  await turn("Create a 4-beat pattern for pads that's the chords C, G, Am, F", [
    [
      'create_pattern',
      {
        name: 'pad chords',
        lengthBeats: 4,
        chords: [
          { symbol: 'C', beats: 1 },
          { symbol: 'G', beats: 1 },
          { symbol: 'Am', beats: 1 },
          { symbol: 'F', beats: 1 },
        ],
      },
    ],
  ]);
  await turn('Assign that pattern to track 1', [['edit_pattern', { pattern: 'p1', track: 1 }]]);
  await turn('Add that to the song at measure 5', [['place_pattern', { pattern: 'p1', bar: 5 }]]);

  const s = await song();
  assert.deepEqual(
    s.tracks.map((t) => ({ number: t.number, name: t.name, program: t.program, channel: t.channel, clips: t.clips })),
    [{ number: 1, name: 'Pad 2 (warm)', program: 89, channel: 1, clips: [{ pattern: 'p1', bar: 5, bars: 1 }] }],
  );
  const pattern = s.patterns[0];
  assert.equal(pattern.track, 1);
  // Voice-led: every chord stays near C4 instead of jumping by its root.
  const chords = [0, 1, 2, 3].map((beat) => pattern.notes.filter((n) => n.start === beat).map((n) => pitchName(n.pitch)));
  assert.deepEqual(chords, [
    ['C4', 'E4', 'G4'],
    ['B3', 'D4', 'G4'],
    ['C4', 'E4', 'A4'],
    ['C4', 'F4', 'A4'],
  ]);
  assert.ok((await results()).every((r) => !r.error), describePattern(pattern));
  await harness.close(context);
});

test('a bad edit is reported to the model and leaves the song unchanged', async () => {
  const { harness, turn, song, results } = await open();
  await turn('Put the verse on track 3', [['place_pattern', { pattern: 'verse', track: 3, bar: 1 }]]);
  await turn('Make a pattern with a note past its end', [
    ['create_pattern', { name: 'x', lengthBeats: 4, notes: [{ pitch: 'C4', start: 4, duration: 1 }] }],
  ]);
  await turn('Chord with a typo', [['create_pattern', { name: 'y', lengthBeats: 4, chords: [{ symbol: 'Hm', beats: 4 }] }]]);

  const r = await results();
  assert.deepEqual(r.map((x) => x.error), [true, true, true]);
  assert.match(r[0].text, /no pattern "verse"; patterns: none yet/);
  assert.match(r[1].text, /start at or after beat 4/);
  assert.match(r[2].text, /"Hm" is not a chord symbol/);
  const s = await song();
  assert.equal(s.patterns.length, 0);
  assert.equal(s.nextPattern, 1);
  await harness.close(context);
});

test('the model may send null for optional fields', async () => {
  const { harness, turn, song, results } = await open();
  await turn('Track 2 is strings', [['set_track', { track: 2, program: 48, name: null, channel: null }]]);
  assert.deepEqual(await results(), [{ error: false, text: 'Track 2 "String Ensemble 1" plays String Ensemble 1 (program 48) on channel 1.' }]);
  assert.equal((await song()).tracks[0].program, 48);
  await harness.close(context);
});

test('a drum track and a drum grid', async () => {
  const { harness, turn, song, results } = await open();
  await turn('Make track 3 drums with an 808 kit', [['set_track', { track: 3, drums: true, program: 25 }]]);
  await turn('A basic rock beat', [
    [
      'create_pattern',
      {
        name: 'rock beat',
        lengthBeats: 4,
        track: 3,
        drums: [
          { sound: 'kick', steps: 'x.......x.x.....' },
          { sound: 'snare', steps: '....X.......X...' },
          { sound: 'closed-hat', steps: 'x.o.x.o.x.o.x.o.' },
        ],
      },
    ],
  ]);
  const s = await song();
  assert.deepEqual(s.tracks[0], { number: 3, name: 'Drums', program: 25, channel: 10, clips: [] });
  const notes = s.patterns[0].notes;
  assert.deepEqual(notes.filter((n) => n.pitch === 36).map((n) => n.start), [0, 2, 2.5]);
  assert.deepEqual(notes.filter((n) => n.pitch === 38).map((n) => [n.start, n.velocity]), [[1, 127], [3, 127]]);
  assert.equal(notes.filter((n) => n.pitch === 42).length, 8);
  const r = await results();
  assert.equal(r[0].text, 'Track 3 "Drums" is a drum track: TR-808 Kit on channel 10.');
  // The model reads drums back as the grid it wrote, not as note names.
  assert.match(r[1].text, /kick +x\.\.\.\.\.\.\.x\.x\.\.\.\.\.\n {2}snare +\.\.\.\.X\.\.\.\.\.\.\.X\.\.\.\n {2}closed-hat +x\.o\.x\.o/);
  await harness.close(context);
});

test('a bad drum step is explained', async () => {
  const { harness, turn, results } = await open();
  await turn('Drums', [['set_track', { track: 1, drums: true }], ['create_pattern', { name: 'x', lengthBeats: 4, track: 1, drums: [{ sound: 'kick', steps: 'x..1' }] }]]);
  assert.match((await results())[1].text, /"1" in the kick steps is not a step/);
  await harness.close(context);
});

test("the next turn's request carries no encrypted reasoning from earlier turns", async () => {
  const { harness, root, faux } = await open();
  const ask = async (text: string) => (await root.submit({ type: 'input', content: text }, context)).wait(context);
  // Turn 1's answer carries encrypted reasoning, as OpenAI's models' answers do.
  const thought = { ...fauxThinking('which pad?'), thinkingSignature: '{"type":"reasoning.encrypted","data":"from-azure"}' };
  faux.setResponses([fauxAssistantMessage([thought, fauxText('Done.')])]);
  await ask('one');
  let sent: unknown[] = [];
  faux.setResponses([
    (request) => {
      sent = [...request.messages];
      return fauxAssistantMessage('ok');
    },
  ]);
  await ask('two');
  assert.ok(sent.length > 0);
  assert.doesNotMatch(JSON.stringify(sent), /from-azure/);
  // Only the request changed: the transcript keeps everything.
  const page = await root.entries({}, 100, undefined, context);
  assert.match(JSON.stringify(page.items), /from-azure/);
  await harness.close(context);
});

test('"in bar 2, raise the resonance on track 2 over 4 bars", then move the clip', async () => {
  const { harness, turn, song, results } = await open();
  await turn('setup', [
    ['set_track', { track: 2, program: 38 }],
    ['create_pattern', { name: 'bass', lengthBeats: 4, track: 2, notes: [{ pitch: 'C2', start: 0, duration: 1 }] }],
    ['place_pattern', { pattern: 'p1', bar: 1, bars: 3 }],
    ['place_pattern', { pattern: 'p1', bar: 4, bars: 4 }],
  ]);
  await turn('in measure 2, raise the resonance on track 2 by 50% over the next 4 bars', [
    ['set_automation', { track: 2, cc: 21, label: 'resonance', points: [{ bar: 2, value: 64 }, { bar: 6, value: 127 }] }],
  ]);
  const r = await results();
  assert.equal(r.at(-1)!.text, 'Track 2, CC 21 (resonance): 64 → 127 from bar 2 to bar 6, on p1 at bars 1-3 and p1 at bars 4-7.');
  const [first, second] = (await song()).tracks[0].clips;
  assert.deepEqual(first.automation, [{ cc: 21, label: 'resonance', points: [{ beat: 4, value: 64 }, { beat: 12, value: 96 }] }]);
  assert.deepEqual(second.automation, [{ cc: 21, label: 'resonance', points: [{ beat: 0, value: 96 }, { beat: 8, value: 127 }] }]);

  await turn('move the second one to bar 9', [['move_clip', { track: 2, bar: 4, toBar: 9 }]]);
  assert.equal((await results()).at(-1)!.text, 'Moved p1 to track 2 at bars 9-12, with its automation (resonance (CC 21)).');
  assert.deepEqual((await song()).tracks[0].clips[1], { pattern: 'p1', bar: 9, bars: 4, automation: second.automation });
  await harness.close(context);
});

test('a track on a synth with its own sounds sends no program change', async () => {
  const { harness, turn, song, results } = await open();
  await turn('track 1 is the 303 on the Arkeology synth, slot on channel 8', [
    ['set_track', { track: 1, program: 0, channel: 8, port: 'Arkeology', name: '303', sendProgram: false }],
  ]);
  assert.equal((await results())[0].text, 'Track 1 "303" sends no program change, so the device keeps its own sound, on channel 8 of the output matching "Arkeology".');
  assert.equal((await song()).tracks[0].program, undefined);
  await turn('send it program 5 after all', [['set_track', { track: 1, program: 5, sendProgram: true }]]);
  assert.equal((await song()).tracks[0].program, 5);
  assert.equal((await song()).tracks[0].name, '303');
  await harness.close(context);
});

test('"strum C G Am F" with the guitar input', async () => {
  const { harness, turn, song, results } = await open();
  await turn('strum C G Am F, a bar each, folk', [
    [
      'create_pattern',
      {
        name: 'strum',
        lengthBeats: 16,
        guitar: { chords: ['C', 'G', 'Am', 'F'].map((symbol) => ({ symbol, beats: 4 })), pattern: 'folk', strength: 'medium' },
      },
    ],
  ]);
  const [r] = await results();
  assert.equal(r.error, false, r.text);
  assert.match(r.text, /^Created p1 "strum" · 16 beats · \d+ notes\. Strummed C x32010, G 320003, Am x02210, F 133211, folk \(D\.DU\.UDU\), medium\.$/);
  const notes = (await song()).patterns[0].notes;
  // Six strokes a bar, downstrokes on 5 or 6 strings, upstrokes on 4.
  assert.ok(notes.length > 4 * 6 * 4 && notes.length < 4 * 6 * 6, String(notes.length));
  assert.ok(notes.every((n) => n.start < 16 && n.duration > 0));
  await harness.close(context);
});
