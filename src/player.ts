// The main thread's handle on the MIDI clock thread.

import { Worker } from 'node:worker_threads';
import { Context, Effect, Layer, PubSub, Stream, SubscriptionRef } from 'effect';
import type { FromWorker, ToWorker } from './player-worker.ts';
import type { Rendered } from './render.ts';

export interface PlayerState {
  readonly playing: boolean;
  /** Beats from the start of the loaded render. */
  readonly beat: number;
  /** Every MIDI output on the system. */
  readonly ports: readonly string[];
  /** For each output asked for by part of its name ("microfreak"), the port it is connected to, or null. */
  readonly connected: Readonly<Record<string, string | null>>;
}

export interface PlayerApi {
  readonly state: SubscriptionRef.SubscriptionRef<PlayerState>;
  /** Problems with the MIDI output, as they happen. */
  readonly errors: Stream.Stream<string>;
  /** Keep these outputs open, each the first port whose name contains it. */
  readonly setOutputs: (wants: readonly string[]) => Effect.Effect<void>;
  /** Look for MIDI outputs now; the answer is the state after the look. */
  readonly scan: Effect.Effect<PlayerState>;
  /** Replace what plays. While playing, it continues from the same position. */
  readonly load: (rendered: Rendered, loop: boolean) => Effect.Effect<void>;
  /** Play what is loaded, from `from` beats in (default the beginning). */
  readonly play: (bpm: number, from?: number) => Effect.Effect<void>;
  readonly setBpm: (bpm: number) => Effect.Effect<void>;
  readonly stop: Effect.Effect<void>;
}

export class Player extends Context.Service<Player, PlayerApi>()('ark/Player') {
  static readonly layer = Layer.effect(
    Player,
    Effect.gen(function* () {
      const state = yield* SubscriptionRef.make<PlayerState>({ playing: false, beat: 0, ports: [], connected: {} });
      /** Bumped by every port report, so a scan can wait for the next one. */
      const reports = yield* PubSub.unbounded<void>();
      const errors = yield* PubSub.unbounded<string>();
      const run = Effect.runForkWith(yield* Effect.context<never>());
      const wakeBuffer = new SharedArrayBuffer(4);
      const wake = new Int32Array(wakeBuffer);

      const worker = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const w = new Worker(new URL('./player-worker.ts', import.meta.url), { workerData: { wake: wakeBuffer } });
          // The clock loop never yields to the event loop, so it must not keep the process alive.
          w.unref();
          return w;
        }),
        (w) =>
          Effect.gen(function* () {
            post(w, { type: 'panic' });
            // Give the all-notes-off a moment to leave before the thread goes.
            yield* Effect.sleep('50 millis');
            yield* Effect.promise(() => w.terminate());
          }),
      );
      function post(w: Worker, msg: ToWorker) {
        w.postMessage(msg);
        Atomics.store(wake, 0, 1);
        Atomics.notify(wake, 0);
      }
      const send = (msg: ToWorker) => Effect.sync(() => post(worker, msg));

      worker.on('message', (m: FromWorker) => {
        if (m.type === 'position') run(SubscriptionRef.update(state, (s) => ({ ...s, beat: m.beat, playing: m.playing })));
        else if (m.type === 'ended') run(SubscriptionRef.update(state, (s) => ({ ...s, playing: false })));
        else if (m.type === 'ports') {
          run(
            SubscriptionRef.update(state, (s) => ({ ...s, ports: m.ports, connected: m.connected })).pipe(
              Effect.andThen(PubSub.publish(reports, undefined)),
            ),
          );
        }
        else if (m.type === 'error') run(PubSub.publish(errors, m.message));
      });
      worker.on('error', (e: Error) => run(PubSub.publish(errors, `the MIDI thread crashed: ${e.message}`)));

      const api: PlayerApi = {
        state,
        errors: Stream.fromPubSub(errors),
        setOutputs: (wants) => send({ type: 'outputs', wants }),
        scan: Effect.scoped(
          Effect.gen(function* () {
            const next = yield* PubSub.subscribe(reports);
            yield* send({ type: 'scan' });
            // A CoreMIDI scan is quick; don't hang if the thread is gone.
            yield* PubSub.take(next).pipe(Effect.timeout('2 seconds'), Effect.ignore);
            return yield* SubscriptionRef.get(state);
          }),
        ),
        load: (rendered, loop) => send({ type: 'load', events: rendered.events, length: rendered.length, loop }),
        play: (bpm, from = 0) =>
          SubscriptionRef.update(state, (s) => ({ ...s, playing: true, beat: from })).pipe(Effect.andThen(send({ type: 'play', bpm, from }))),
        setBpm: (bpm) => send({ type: 'bpm', bpm }),
        stop: send({ type: 'stop' }).pipe(Effect.andThen(SubscriptionRef.update(state, (s) => ({ ...s, playing: false })))),
      };
      return api;
    }),
  );
}
