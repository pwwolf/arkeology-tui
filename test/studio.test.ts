// The Studio with a scripted model: undo, redo, forks and reopening a session.

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NodeServices } from '@effect/platform-node';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import type { LiveState } from '@earendil-works/pi-durable';
import { Effect, Layer, PubSub, Stream, SubscriptionRef } from 'effect';
import { AppConfig } from '../src/config.ts';
import { McpServers } from '../src/mcp.ts';
import { Models } from '../src/models.ts';
import { Player, type PlayerApi, type PlayerState, type RecordEvent, type Speakers } from '../src/player.ts';
import { SPEAKERS } from '../src/render.ts';
import { Sessions } from '../src/sessions.ts';
import { resolve } from '../src/catalog.ts';
import { Studio, type StudioView } from '../src/studio.ts';
import type { Which } from '../src/sessions.ts';

const faux = fauxProvider();
const dataDir = mkdtempSync(join(tmpdir(), 'ark-studio-'));
const config = () => ({ dataDir, model: { provider: 'faux', modelId: 'faux-1' }, midiPort: 'no-such-port' });

function studioLayer(which: Which = { kind: 'named', name: 'versions' }) {
  const models = createModels();
  models.setProvider(faux.provider);
  const appConfig = Layer.succeed(AppConfig, config());
  return Studio.layer(which).pipe(
    Layer.provide([Sessions.layer, Player.layer, McpServers.layer, Layer.succeed(Models, models)]),
    Layer.provide(appConfig),
    Layer.provide(NodeServices.layer),
  );
}

const run = <A>(body: (studio: Studio['Service']) => Effect.Effect<A>, which?: Which) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* body(yield* Studio);
    }).pipe(Effect.provide(studioLayer(which))),
  );

/** Send a message the model answers with these tool calls, and wait for the turn to end. */
const turn = (studio: Studio['Service'], text: string, calls: [string, Record<string, unknown>][]) =>
  Effect.gen(function* () {
    faux.setResponses([
      ...calls.map(([name, args]) => fauxAssistantMessage(fauxToolCall(name, args as never), { stopReason: 'toolUse' })),
      fauxAssistantMessage('Done.'),
    ]);
    const before = (yield* SubscriptionRef.get(studio.view)).conversation.entries.length;
    yield* studio.submit(text, 'steer');
    yield* studio.changes.pipe(
      Stream.filter((v) => v.conversation.entries.length > before + calls.length && !(v.conversation.docs['pi.live'] as LiveState | undefined)?.run),
      Stream.runHead,
      Effect.timeout('10 seconds'),
      Effect.orDie,
    );
  });

const tracks = (v: StudioView) => v.song.tracks.map((t) => `${t.number}:${t.program ?? '-'}`);
const lastUser = (v: StudioView) => {
  const m = v.conversation.entries.findLast((e) => e.kind === 'pi.user')?.model?.[0];
  return m?.role === 'user' && typeof m.content !== 'string' ? (m.content[0] as { text: string }).text : '';
};

test('undo, redo and fork, and the session reopens where you were', async () => {
  // Made with a name (--new), then reopened by it (--session).
  await run(
    (studio) =>
    Effect.gen(function* () {
      const view = () => SubscriptionRef.get(studio.view);
      yield* turn(studio, 'a pad on track 1', [['set_track', { track: 1, program: 89 }]]);
      yield* turn(studio, 'drums on track 2', [['set_track', { track: 2, drums: true }]]);
      assert.deepEqual(tracks(yield* view()), ['1:89', '2:-']);
      assert.equal((yield* view()).version.label, 'v1');

      // Undo: the song and the conversation as they were before "drums on track 2".
      assert.equal(yield* studio.undo, 'Undid "drums on track 2". /redo brings it back.');
      assert.deepEqual(tracks(yield* view()), ['1:89']);
      assert.equal(lastUser(yield* view()), 'a pad on track 1');
      assert.equal((yield* view()).version.label, 'v2');

      // Undo again goes further back, without a chain of empty versions.
      yield* studio.undo;
      assert.deepEqual(tracks(yield* view()), []);
      yield* studio.redo;
      yield* studio.redo;
      assert.deepEqual(tracks(yield* view()), ['1:89', '2:-']);
      assert.equal((yield* view()).version.label, 'v1');
      assert.equal(yield* studio.redo, 'Nothing to redo.');

      // A fork: a named copy; changing it leaves the original as it was.
      assert.match(yield* studio.fork('darker'), /^Now on v4 darker, a copy of v1\./);
      yield* turn(studio, 'make the pad strings', [['set_track', { track: 1, program: 48 }]]);
      assert.deepEqual(tracks(yield* view()), ['1:48', '2:-']);
      assert.deepEqual(
        (yield* studio.versions).map((v) => [v.depth, v.label, v.current]),
        [
          [0, 'v1', false],
          [1, 'v4 darker', true],
        ],
      );
      yield* studio.switchVersion((yield* studio.versions)[0].id);
      assert.deepEqual(tracks(yield* view()), ['1:89', '2:-']);
      yield* studio.switchVersion((yield* studio.versions)[1].id);
    }),
    { kind: 'new', name: 'versions' },
  );

  // Reopened: on the fork, with its song.
  await run((studio) =>
    Effect.gen(function* () {
      const v = yield* SubscriptionRef.get(studio.view);
      assert.equal(v.version.label, 'v4 darker');
      assert.deepEqual(tracks(v), ['1:48', '2:-']);
      assert.equal(lastUser(v), 'make the pad strings');
    }),
  );
});

test('sessions: unused ones are not kept, names find them, bad names fail', async () => {
  const sessionsDir = join(dataDir, 'sessions');
  const files = () => readdirSync(sessionsDir).filter((f) => f.endsWith('.sqlite')).sort();
  const before = files();
  // Opened and quit without doing anything: gone.
  await run(() => Effect.void, { kind: 'new' });
  assert.deepEqual(files(), before);
  // Named and used: kept, and found by its name.
  await run(
    (studio) =>
      Effect.gen(function* () {
        assert.equal((yield* SubscriptionRef.get(studio.view)).session.title, 'Acid Jam');
        yield* studio.rename('Acid Jam Two');
      }),
    { kind: 'new', name: 'Acid Jam' },
  );
  assert.ok(files().includes('acid-jam.sqlite'));
  const find = (name: string) =>
    Effect.runPromise(resolve(name).pipe(Effect.provide(Sessions.layer.pipe(Layer.provide(Layer.succeed(AppConfig, config())), Layer.provide(NodeServices.layer)))));
  assert.equal(await find('Acid Jam Two'), 'acid-jam');
  assert.equal(await find('acid-jam.sqlite'), 'acid-jam');
  await assert.rejects(find('no such song'), /there is no session "no such song". Sessions: .*"Acid Jam Two" \(acid-jam\)/);
  // A new session can't take a name that's in use.
  await assert.rejects(run(() => Effect.void, { kind: 'new', name: 'acid jam' }), /already a session "acid-jam"/);
});

test('a hand edit is saved like any other, and the next message tells the agent', async () => {
  await run(
    (studio) =>
      Effect.gen(function* () {
        yield* turn(studio, 'a pattern', [['create_pattern', { name: 'riff', lengthBeats: 4, notes: [{ pitch: 'C4', start: 0, duration: 1 }] }]]);
        yield* studio.setPatternNotes('p1', [{ pitch: 62, start: 1, duration: 0.5, velocity: 100 }]);
        assert.deepEqual((yield* SubscriptionRef.get(studio.view)).song.patterns[0].notes, [{ pitch: 62, start: 1, duration: 0.5, velocity: 100 }]);
        yield* turn(studio, 'now add a second note', []);
        const said = (v: StudioView) => {
          const m = v.conversation.entries.findLast((e) => e.kind === 'pi.user')?.model?.[0];
          return m?.role === 'user' && typeof m.content !== 'string' ? m.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n') : '';
        };
        assert.match(said(yield* SubscriptionRef.get(studio.view)), /The user changed p1 by hand since your last turn/);
        // Only once: the message after that doesn't repeat it.
        yield* turn(studio, 'thanks', []);
        assert.doesNotMatch(said(yield* SubscriptionRef.get(studio.view)), /changed p1 by hand/);
      }),
    { kind: 'new', name: 'hand edits' },
  );
});

/** A stand-in player: remembers the take Studio starts, and lets a test push recording events. */
function fakePlayer(name: string, speakers: Speakers = { device: 'Test Speakers', latencyMs: 5 }) {
  const events = Effect.runSync(PubSub.unbounded<RecordEvent>());
  const fake = { take: undefined as number | undefined, loaded: [] as readonly { data: readonly number[]; out: string }[], offset: 0 };
  const state = Effect.runSync(SubscriptionRef.make<PlayerState>({ playing: false, beat: 0, ports: [], connected: {}, inputs: ['test keys'] }));
  const player: PlayerApi = {
    state,
    errors: Stream.empty,
    subscribeRecords: PubSub.subscribe(events),
    setOutputs: () => Effect.void,
    excludeInputs: () => Effect.void,
    scan: SubscriptionRef.get(state),
    load: (rendered) => Effect.sync(() => void (fake.loaded = rendered.events)),
    play: (_bpm, _from, record) => Effect.sync(() => void (fake.take = record)),
    setBpm: () => Effect.void,
    stop: Effect.void,
    speakers: Effect.succeed(speakers),
    setClickOffset: (ms) => Effect.sync(() => void (fake.offset = ms)),
  };
  const models = createModels();
  models.setProvider(faux.provider);
  const layer = Studio.layer({ kind: 'new', name }).pipe(
    Layer.provide([Sessions.layer, McpServers.layer, Layer.succeed(Models, models), Layer.succeed(Player, player)]),
    Layer.provide(Layer.succeed(AppConfig, config())),
    Layer.provide(NodeServices.layer),
  );
  const push = (e: RecordEvent) => PubSub.publish(events, e);
  return { layer, fake, push };
}

test('recording: a pass and the take-end back to back both keep their notes', async () => {
  const { layer, fake, push } = fakePlayer('recording race');
  await Effect.runPromise(
    Effect.gen(function* () {
      const studio = yield* Studio;
      yield* turn(studio, 'a pattern to play into', [['create_pattern', { name: 'riff', lengthBeats: 4, notes: [] }]]);
      yield* studio.record('p1');
      const n = fake.take!;
      // Count-in over; pass 1 plays C4; the loop comes round; E4; stop at once.
      yield* push({ type: 'pass', take: n });
      yield* push({ type: 'take', take: n, data: [0x90, 60, 100], beat: 0.5 });
      yield* push({ type: 'take', take: n, data: [0x80, 60, 0], beat: 1 });
      yield* push({ type: 'pass', take: n });
      yield* push({ type: 'take', take: n, data: [0x90, 64, 100], beat: 5 });
      yield* push({ type: 'take-end', take: n, beat: 5.5 });
      const pitches = () => SubscriptionRef.get(studio.view).pipe(Effect.map((v) => v.song.patterns[0].notes.map((x) => x.pitch).sort()));
      for (let i = 0; i < 100 && (yield* pitches()).length < 2; i++) yield* Effect.sleep('20 millis');
      // Let any late save land, then check nothing was overwritten.
      yield* Effect.sleep('200 millis');
      assert.deepEqual(yield* pitches(), [60, 64]);
      assert.equal((yield* SubscriptionRef.get(studio.view)).transport.recording, null);
      // Played on channel 2 while the pattern plays back on channel 1: one warning, not one per note.
      yield* studio.record('p1');
      const m = fake.take!;
      yield* push({ type: 'pass', take: m });
      for (const beat of [0.25, 0.75]) yield* push({ type: 'take', take: m, data: [0x91, 67, 90], beat });
      yield* push({ type: 'take-end', take: m, beat: 1 });
      yield* Effect.sleep('200 millis');
      const warnings = (yield* SubscriptionRef.get(studio.view)).notices.filter((x) => /playing on channel 2/.test(x.text));
      assert.equal(warnings.length, 1);
      assert.match(warnings[0].text, /set the keyboard to channel 1/);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});

test('recording into a new pattern: made on the track, then recorded into', async () => {
  const { layer, fake, push } = fakePlayer('record new');
  await Effect.runPromise(
    Effect.gen(function* () {
      const studio = yield* Studio;
      yield* turn(studio, 'a bass track', [['set_track', { track: 2, program: 33 }]]);
      assert.match(yield* studio.recordNew({ bars: 2, track: 2 }), /^Recording into p1 "take 1"/);
      const n = fake.take!;
      yield* push({ type: 'pass', take: n });
      yield* push({ type: 'take', take: n, data: [0x90, 40, 100], beat: 1 });
      yield* push({ type: 'take-end', take: n, beat: 2 });
      const pattern = () => SubscriptionRef.get(studio.view).pipe(Effect.map((v) => v.song.patterns[0]));
      for (let i = 0; i < 100 && !(yield* pattern()).notes.length; i++) yield* Effect.sleep('20 millis');
      const p = yield* pattern();
      assert.deepEqual([p.name, p.lengthBeats, p.track, p.notes.map((x) => [x.pitch, x.start, x.duration])], ['take 1', 8, 2, [[40, 1, 1]]]);
      // The next one is "take 2", on the first track by default.
      assert.match(yield* studio.recordNew({}), /^Recording into p2 "take 2"/);
      assert.equal((yield* SubscriptionRef.get(studio.view)).song.patterns[1].track, 2);
      yield* push({ type: 'take-end', take: fake.take!, beat: 0 });
      // A track that isn't there.
      assert.match(yield* studio.recordNew({ track: 9 }), /^Couldn't make the pattern: there is no track 9/);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});

test('a running take is not ended by playing its pattern or by the agent', async () => {
  const { layer, fake, push } = fakePlayer('take guard');
  await Effect.runPromise(
    Effect.gen(function* () {
      const studio = yield* Studio;
      yield* studio.recordNew({ name: 'organ chords' });
      const n = fake.take!;
      yield* push({ type: 'pass', take: n });
      yield* push({ type: 'take', take: n, data: [0x90, 60, 100], beat: 0.25 });
      // Playing the pattern being recorded (Enter in the pattern view, p in the editor) leaves the take running.
      assert.equal(yield* studio.playPattern('p1'), 'Already recording into p1: keep playing. /stop ends the take.');
      assert.equal(fake.take, n);
      // The agent's play tool is refused while the user records.
      yield* turn(studio, 'let me hear it', [['play', { pattern: 'p1' }]]);
      const said = (yield* SubscriptionRef.get(studio.view)).conversation.entries.findLast((e) => e.kind === 'pi.tool-result')?.model?.[0];
      assert.match(JSON.stringify(said), /The user is recording into p1/);
      assert.equal(fake.take, n);
      // The take ends when asked, saying what it kept.
      yield* push({ type: 'take', take: n, data: [0x80, 60, 0], beat: 1 });
      yield* push({ type: 'take-end', take: n, beat: 1.5 });
      const ended = () => SubscriptionRef.get(studio.view).pipe(Effect.map((v) => v.notices.some((x) => x.text === 'Recording into p1 stopped: kept 1 note.')));
      for (let i = 0; i < 100 && !(yield* ended()); i++) yield* Effect.sleep('20 millis');
      assert.ok(yield* ended());
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});

test('the click sounds through the speakers while recording, and can go to MIDI, be turned off or always on', async () => {
  const { layer, fake, push } = fakePlayer('click');
  await Effect.runPromise(
    Effect.gen(function* () {
      const studio = yield* Studio;
      yield* turn(studio, 'a synth track', [['set_track', { track: 1, port: 'arkeology', sendProgram: false }]]);
      const clicks = () => fake.loaded.filter((e) => e.data[1] === 37 && (e as { click?: boolean }).click);
      const notes = [{ pitch: 60, start: 0, duration: 1, velocity: 90 }];
      const takeEnds = () =>
        Effect.gen(function* () {
          yield* push({ type: 'take-end', take: fake.take!, beat: 0 });
          for (let i = 0; i < 50 && (yield* SubscriptionRef.get(studio.view)).transport.recording; i++) yield* Effect.sleep('20 millis');
        });
      // Recording a 2-bar pattern: 8 clicks, through the speakers.
      assert.match(yield* studio.recordNew({ bars: 2, track: 1 }), /Click through Test Speakers;/);
      assert.equal(clicks().length, 8);
      assert.ok(clicks().every((e) => e.out === SPEAKERS));
      yield* takeEnds();
      // Playing a pattern normally: no click.
      yield* studio.setPatternNotes('p1', notes);
      yield* studio.playPattern('p1');
      assert.equal(clicks().length, 0);
      // MIDI: a rim on channel 10 of the track's output; the offset is for the speakers.
      assert.equal(yield* studio.setClick({ to: 'midi' }), "Click on while recording: a rim on channel 10 of the played track's output.");
      yield* studio.record('p1');
      assert.ok(clicks().length === 8 && clicks().every((e) => e.out === 'arkeology' && e.data[0] === 0x99));
      yield* takeEnds();
      assert.equal(yield* studio.setClick({ to: 'speakers', offset: -10 }), "Click on while recording, through the computer's speakers, 10 ms earlier.");
      yield* studio.record('p1');
      assert.equal(fake.offset, -10);
      yield* takeEnds();
      // Off: none while recording either. Always: on ordinary playback too.
      assert.equal(yield* studio.setClick({ when: 'off' }), 'Click off.');
      yield* studio.record('p1');
      assert.equal(clicks().length, 0);
      yield* takeEnds();
      yield* studio.setClick({ when: 'always' });
      yield* studio.playPattern('p1');
      assert.equal(clicks().length, 8);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});

test("when the speakers can't play the click, it goes to MIDI instead, and recording says so", async () => {
  const { layer, fake } = fakePlayer('no speakers', { unavailable: 'no audio device' });
  await Effect.runPromise(
    Effect.gen(function* () {
      const studio = yield* Studio;
      yield* turn(studio, 'a synth track', [['set_track', { track: 1, port: 'arkeology', sendProgram: false }]]);
      const text = yield* studio.recordNew({ bars: 1, track: 1 });
      assert.match(text, /The speakers can't play the click \(no audio device\), so it's a rim on channel 10/);
      assert.ok(fake.loaded.some((e) => e.out === 'arkeology' && e.data[0] === 0x99 && e.data[1] === 37));
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
