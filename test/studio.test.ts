// The Studio with a scripted model: undo, redo, forks and reopening a session.

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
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
import { Studio, type StudioView } from '../src/studio.ts';

const faux = fauxProvider();
const dataDir = mkdtempSync(join(tmpdir(), 'ark-studio-'));

function studioLayer() {
  const models = createModels();
  models.setProvider(faux.provider);
  const config = Layer.succeed(AppConfig, { dataDir, model: { provider: 'faux', modelId: 'faux-1' }, midiPort: 'no-such-port' });
  return Studio.layer({ kind: 'named', name: 'versions' }).pipe(
    Layer.provide([Sessions.layer, Player.layer, McpServers.layer, Layer.succeed(Models, models)]),
    Layer.provide(config),
    Layer.provide(NodeServices.layer),
  );
}

const run = <A>(body: (studio: Studio['Service']) => Effect.Effect<A>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* body(yield* Studio);
    }).pipe(Effect.provide(studioLayer())),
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

const tracks = (v: StudioView) => v.song.tracks.map((t) => `${t.number}:${t.program}`);
const lastUser = (v: StudioView) => {
  const m = v.conversation.entries.findLast((e) => e.kind === 'pi.user')?.model?.[0];
  return m?.role === 'user' && typeof m.content !== 'string' ? (m.content[0] as { text: string }).text : '';
};

test('undo, redo and fork, and the session reopens where you were', async () => {
  await run((studio) =>
    Effect.gen(function* () {
      const view = () => SubscriptionRef.get(studio.view);
      yield* turn(studio, 'a pad on track 1', [['set_track', { track: 1, program: 89 }]]);
      yield* turn(studio, 'drums on track 2', [['set_track', { track: 2, drums: true }]]);
      assert.deepEqual(tracks(yield* view()), ['1:89', '2:0']);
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
      assert.deepEqual(tracks(yield* view()), ['1:89', '2:0']);
      assert.equal((yield* view()).version.label, 'v1');
      assert.equal(yield* studio.redo, 'Nothing to redo.');

      // A fork: a named copy; changing it leaves the original as it was.
      assert.match(yield* studio.fork('darker'), /^Now on v4 darker, a copy of v1\./);
      yield* turn(studio, 'make the pad strings', [['set_track', { track: 1, program: 48 }]]);
      assert.deepEqual(tracks(yield* view()), ['1:48', '2:0']);
      assert.deepEqual(
        (yield* studio.versions).map((v) => [v.depth, v.label, v.current]),
        [
          [0, 'v1', false],
          [1, 'v4 darker', true],
        ],
      );
      yield* studio.switchVersion((yield* studio.versions)[0].id);
      assert.deepEqual(tracks(yield* view()), ['1:89', '2:0']);
      yield* studio.switchVersion((yield* studio.versions)[1].id);
    }),
  );

  // Reopened: on the fork, with its song.
  await run((studio) =>
    Effect.gen(function* () {
      const v = yield* SubscriptionRef.get(studio.view);
      assert.equal(v.version.label, 'v4 darker');
      assert.deepEqual(tracks(v), ['1:48', '2:0']);
      assert.equal(lastUser(v), 'make the pad strings');
    }),
  );
});
