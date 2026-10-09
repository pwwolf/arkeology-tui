// The main thread's handle on the MIDI clock thread, the MIDI input thread,
// and the speaker thread that plays the metronome through the computer's
// speakers (started the first time a click is meant to go there).

import { MessageChannel, Worker } from 'node:worker_threads';
import { Context, Effect, Layer, PubSub, type Scope, Stream, SubscriptionRef } from 'effect';
import type { FromInput, ToInput } from './midi-in-worker.ts';
import type { FromWorker, ToWorker } from './player-worker.ts';
import type { Rendered } from './render.ts';
import type { FromSpeaker, ToSpeaker } from './speaker-worker.ts';

/** The speaker click's output, once opened: the device it plays on, or why it couldn't. */
export type Speakers = { readonly device: string; readonly latencyMs: number } | { readonly unavailable: string };

export interface PlayerState {
  readonly playing: boolean;
  /** Beats from the start of the loaded render. */
  readonly beat: number;
  /** Every MIDI output on the system. */
  readonly ports: readonly string[];
  /** For each output asked for by part of its name ("microfreak"), the port it is connected to, or null. */
  readonly connected: Readonly<Record<string, string | null>>;
  /** The MIDI inputs (keyboards, controllers) listened to, for recording. */
  readonly inputs: readonly string[];
}

/** While recording: what the clock thread reports, in beats since the count-in ended. */
export type RecordEvent =
  | { readonly type: 'take'; readonly take: number; readonly data: readonly number[]; readonly beat: number }
  | { readonly type: 'pass'; readonly take: number }
  | { readonly type: 'take-end'; readonly take: number; readonly beat: number };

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
  /** Play what is loaded, from `from` beats in (default the beginning); with `record` (a take number), capture the keyboard after the count-in. */
  readonly play: (bpm: number, from?: number, record?: number) => Effect.Effect<void>;
  /**
   * Recording events from now on, for the life of the scope. Subscribing is
   * immediate, so nothing published after this returns is missed.
   */
  readonly subscribeRecords: Effect.Effect<PubSub.Subscription<RecordEvent>, never, Scope.Scope>;
  /** Don't listen to inputs whose name contains any of these (ark-tui's own outputs). */
  readonly excludeInputs: (names: readonly string[]) => Effect.Effect<void>;
  /** Open the speakers for the click, the first time (waiting for them), and say how that went. */
  readonly speakers: Effect.Effect<Speakers>;
  /** Move the speaker click by this many milliseconds (negative: earlier). */
  readonly setClickOffset: (ms: number) => Effect.Effect<void>;
  readonly setBpm: (bpm: number) => Effect.Effect<void>;
  readonly stop: Effect.Effect<void>;
}

export class Player extends Context.Service<Player, PlayerApi>()('ark/Player') {
  static readonly layer = Layer.effect(
    Player,
    Effect.gen(function* () {
      const state = yield* SubscriptionRef.make<PlayerState>({ playing: false, beat: 0, ports: [], connected: {}, inputs: [] });
      const records = yield* PubSub.unbounded<RecordEvent>();
      /** Bumped by every port report, so a scan can wait for the next one. */
      const reports = yield* PubSub.unbounded<void>();
      const errors = yield* PubSub.unbounded<string>();
      const run = Effect.runForkWith(yield* Effect.context<never>());
      const wakeBuffer = new SharedArrayBuffer(4);
      const wake = new Int32Array(wakeBuffer);

      // The input thread hands keyboard messages straight to the clock thread,
      // and the clock thread hands speaker clicks straight to the speaker thread.
      const channel = new MessageChannel();
      const clicks = new MessageChannel();
      const worker = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const w = new Worker(new URL('./player-worker.ts', import.meta.url), {
            workerData: { wake: wakeBuffer, keys: channel.port1, speaker: clicks.port1 },
            transferList: [channel.port1, clicks.port1],
          });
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
        else run(PubSub.publish(records, m));
      });
      worker.on('error', (e: Error) => run(PubSub.publish(errors, `the MIDI thread crashed: ${e.message}`)));

      // Released before the clock thread (finalizers run in reverse): its ports close first.
      const input = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const w = new Worker(new URL('./midi-in-worker.ts', import.meta.url), {
            workerData: { wake: wakeBuffer, keys: channel.port2 },
            transferList: [channel.port2],
          });
          w.unref();
          w.on('message', (m: FromInput) => {
            if (m.type === 'inputs') run(SubscriptionRef.update(state, (s) => ({ ...s, inputs: m.names })));
            else if (m.type === 'error') run(PubSub.publish(errors, m.message));
          });
          w.on('error', (e: Error) => run(PubSub.publish(errors, `the MIDI input thread crashed: ${e.message}`)));
          return w;
        }),
        (w) =>
          Effect.gen(function* () {
            // Close its ports and wait for that: a MIDI callback into a dying thread crashes.
            yield* Effect.callback<void>((resume) => {
              const done = (m: FromInput) => m.type === 'closed' && resume(Effect.void);
              w.on('message', done);
              w.postMessage({ type: 'close' } satisfies ToInput);
            }).pipe(Effect.timeout('1 second'), Effect.ignore);
            yield* Effect.promise(() => w.terminate());
          }),
      );

      // The speaker thread, started on first use; released first (finalizers run in
      // reverse), closing its audio stream before it goes.
      const speaker = { worker: null as Worker | null, opened: null as Promise<Speakers> | null, offset: 0 };
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          const w = speaker.worker;
          if (!w) return;
          yield* Effect.callback<void>((resume) => {
            w.on('message', (m: FromSpeaker) => m.type === 'closed' && resume(Effect.void));
            w.postMessage({ type: 'close' } satisfies ToSpeaker);
          }).pipe(Effect.timeout('1 second'), Effect.ignore);
          yield* Effect.promise(() => w.terminate());
        }),
      );
      const openSpeakers = () =>
        new Promise<Speakers>((resolve) => {
          const w = new Worker(new URL('./speaker-worker.ts', import.meta.url), {
            workerData: { clicks: clicks.port2 },
            transferList: [clicks.port2],
          });
          w.unref();
          speaker.worker = w;
          w.postMessage({ type: 'offset', ms: speaker.offset } satisfies ToSpeaker);
          w.on('message', (m: FromSpeaker) => {
            if (m.type === 'ready') resolve({ device: m.device, latencyMs: m.latencyMs });
            else if (m.type === 'unavailable') resolve({ unavailable: m.message });
          });
          w.on('error', (e: Error) => {
            resolve({ unavailable: e.message });
            run(PubSub.publish(errors, `the speaker click thread crashed: ${e.message}`));
          });
          // Opening the audio device takes a moment; don't wait forever.
          setTimeout(() => resolve({ unavailable: "the speakers didn't open in time" }), 3000).unref();
        });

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
        play: (bpm, from = 0, record) =>
          SubscriptionRef.update(state, (s) => ({ ...s, playing: true, beat: from })).pipe(
            Effect.andThen(send({ type: 'play', bpm, from, ...(record === undefined ? {} : { record }) })),
          ),
        subscribeRecords: PubSub.subscribe(records),
        excludeInputs: (names) => Effect.sync(() => input.postMessage({ type: 'exclude', names } satisfies ToInput)),
        speakers: Effect.promise(() => (speaker.opened ??= openSpeakers())),
        setClickOffset: (ms) =>
          Effect.sync(() => {
            if (ms === speaker.offset) return;
            speaker.offset = ms;
            speaker.worker?.postMessage({ type: 'offset', ms } satisfies ToSpeaker);
          }),
        setBpm: (bpm) => send({ type: 'bpm', bpm }),
        stop: send({ type: 'stop' }).pipe(Effect.andThen(SubscriptionRef.update(state, (s) => ({ ...s, playing: false })))),
      };
      return api;
    }),
  );
}
