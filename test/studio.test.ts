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
import { Effect, Layer, Stream, SubscriptionRef } from 'effect';
import { AppConfig } from '../src/config.ts';
import { McpServers } from '../src/mcp.ts';
import { Models } from '../src/models.ts';
import { Player } from '../src/player.ts';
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
        assert.match(said(yield* SubscriptionRef.get(studio.view)), /The user edited p1 by hand since your last turn/);
        // Only once: the message after that doesn't repeat it.
        yield* turn(studio, 'thanks', []);
        assert.doesNotMatch(said(yield* SubscriptionRef.get(studio.view)), /edited p1 by hand/);
      }),
    { kind: 'new', name: 'hand edits' },
  );
});
