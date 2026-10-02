// The composing studio: one session's durable Harness, its root conversation
// and song, as one view the TUI renders and the few commands it may send.
//
// Nothing here handles recovery. Opening the Harness resumes whatever an
// earlier process left running, and the view shows it like any other work.

import type { AttachedReplicatedState } from '@earendil-works/chord';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { openrouterProvider } from '@earendil-works/pi-ai/providers/openrouter';
import { type AgentState, type Conversation, type ConversationView, createRegistry, Harness, type Submission } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { Context, Effect, Layer, Stream, SubscriptionRef } from 'effect';
import { AppConfig, type ModelRef } from './config.ts';
import { type SessionError, Sessions, type Which } from './sessions.ts';
import { beatsPerBar, emptySong, findTrack, setTrack, type SongDraft } from './song.ts';
import { applySongEdit, makeComposer, SongDoc, songContext } from './tools.ts';
import { McpServers, type ServerStatus } from './mcp.ts';
import { Player } from './player.ts';
import { describePorts, missingOutputs } from './ports.ts';
import { outputsOf, renderSong } from './render.ts';

const context = BACKGROUND_CONTEXT;

export interface Notice {
  readonly id: number;
  readonly level: 'info' | 'warning' | 'error';
  readonly text: string;
}

export interface ModelChoice extends ModelRef {
  readonly name: string;
  /**
   * Routers (openrouter/auto, typesafe/jev-router) have no fixed price: the
   * catalog lists them at -1 per token, and pi-ai multiplies that by the
   * tokens used, so their recorded cost is meaningless.
   */
  readonly variablePrice: boolean;
}

/** Everything the TUI renders: plain values, no Harness objects. */
export interface StudioView {
  readonly session: { readonly name: string; readonly file: string };
  readonly conversation: ConversationView;
  readonly song: SongDraft;
  readonly models: readonly ModelChoice[];
  readonly notices: readonly Notice[];
  readonly transport: Transport;
}

export interface PlayRange {
  readonly fromBar: number;
  /** Last bar played; the end of the song when absent. */
  readonly toBar?: number | undefined;
  readonly loop: boolean;
}

export interface Transport {
  readonly playing: boolean;
  /** Playhead in beats from the start of the song. */
  readonly beat: number;
  readonly range: PlayRange | null;
  /** Part of the name of the output tracks play to unless they name their own. */
  readonly defaultPort: string;
  /** Every MIDI output there is. */
  readonly ports: readonly string[];
  /** Each output asked for, and the port it is connected to or null. */
  readonly connected: Readonly<Record<string, string | null>>;
}

export function agentOf(view: ConversationView): AgentState {
  return (view.docs['pi.agent'] ?? {}) as AgentState;
}

export interface StudioApi {
  readonly view: SubscriptionRef.SubscriptionRef<StudioView>;
  readonly changes: Stream.Stream<StudioView>;
  /** A prompt when idle; while the agent works, `steer` adds to the current turn and `followUp` queues a turn. */
  readonly submit: (text: string, whenBusy: 'steer' | 'followUp') => Effect.Effect<void>;
  readonly abort: Effect.Effect<void>;
  readonly setModel: (model: ModelRef) => Effect.Effect<void>;
  /** Play bars to the MIDI output; the answer says what is playing, or why nothing is. */
  readonly play: (range: PlayRange) => Effect.Effect<string>;
  readonly stop: Effect.Effect<string>;
  /** Show a notice under the conversation. */
  readonly notify: (level: Notice['level'], text: string) => Effect.Effect<void>;
  /** Send a track, or every track without its own (no `track`), to the first output whose name contains `want`. */
  readonly setPort: (want: string, track?: number) => Effect.Effect<string>;
  /** Look for MIDI outputs now; the answer lists them and what plays to each. */
  readonly ports: Effect.Effect<string>;
  /** Reconnect every MCP server in mcp.json; the answer says which are connected. */
  readonly mcp: Effect.Effect<string>;
}

export class Studio extends Context.Service<Studio, StudioApi>()('ark/Studio') {
  static readonly layer = (which: Which): Layer.Layer<Studio, SessionError, AppConfig | Sessions | Player | McpServers> =>
    Layer.effect(Studio, make(which));
}

const make = (which: Which) =>
  Effect.gen(function* () {
    const config = yield* AppConfig;
    const session = yield* (yield* Sessions).open(which);

    const models = createModels();
    models.setProvider(openrouterProvider());
    const player = yield* Player;
    // The agent's play and stop tools call the studio's, which exist once the studio is built.
    let studio: StudioApi | undefined;
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const registry = createRegistry();
    registry.install(
      makeComposer({
        play: (range) => runPromise(studio!.play({ ...range, loop: range.loop })),
        stop: () => runPromise(studio!.stop),
        ports: () => runPromise(studio!.ports),
      }),
    );
    // Other apps' tools, replaced whenever a server connects (the registry can change while conversations run).
    const mcp = yield* McpServers;
    registry.install(yield* SubscriptionRef.get(mcp.extension));

    let report: (error: unknown) => void = () => {};
    const harness = yield* Effect.acquireRelease(
      Effect.promise(async () =>
        Harness.open(await openNodeSqliteStorage(session.file), { models, registry, onReport: (e) => report(e) }, context),
      ),
      // Close writes no outcome: work in flight resumes when the session is opened again.
      (h) => Effect.promise(() => h.close(context)),
    );
    const root: Conversation = yield* Effect.promise(() =>
      harness.root(context, { agent: session.created ? { model: config.model } : {} }),
    );
    const conversation: AttachedReplicatedState<ConversationView> = yield* Effect.acquireRelease(
      Effect.promise(() => root.viewState(context)),
      (state) => Effect.sync(() => state.dispose()),
    );
    const readSong = Effect.promise(async () => (await harness.snapshot(SongDoc, root.id, context)) ?? emptySong());

    const view = yield* SubscriptionRef.make<StudioView>({
      session: { name: session.name, file: session.file },
      conversation: conversation.value,
      song: yield* readSong,
      models: models.getModels('openrouter').map((m) => ({
        provider: m.provider,
        modelId: m.id,
        name: m.name,
        variablePrice: m.cost.input < 0 || m.cost.output < 0,
      })),
      notices: [],
      transport: { playing: false, beat: 0, range: null, defaultPort: config.midiPort, ports: [], connected: {} },
    });
    const update = (patch: Partial<StudioView>) => SubscriptionRef.update(view, (v) => ({ ...v, ...patch }));
    const defaultPort = (song: SongDraft) => song.port ?? config.midiPort;

    // Keep the player's outputs to the ones the song plays to.
    let outputsKey = '';
    const syncOutputs = (song: SongDraft) =>
      Effect.gen(function* () {
        const wants = outputsOf(song, defaultPort(song));
        if (wants.join('\n') === outputsKey) return;
        outputsKey = wants.join('\n');
        yield* SubscriptionRef.update(view, (v) => ({ ...v, transport: { ...v.transport, defaultPort: defaultPort(song) } }));
        yield* player.setOutputs(wants);
      });
    yield* syncOutputs((yield* SubscriptionRef.get(view)).song);

    let nextNotice = 1;
    const notice = (level: Notice['level'], text: string) =>
      SubscriptionRef.update(view, (v) => ({ ...v, notices: [...v.notices, { id: nextNotice++, level, text }].slice(-10) }));
    const fail = (e: unknown) => notice('error', e instanceof Error ? e.message : String(e));

    // Harness and Chord callbacks run outside any fiber; they hand their updates to this one.
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    report = (e) => runFork(notice('warning', e instanceof Error ? e.message : String(e)));
    const unsubscribeView = conversation.subscribe((value) => runFork(update({ conversation: value })));
    // A song edit is its own commit; re-read the song after every commit and publish it when it changed.
    const unsubscribeCommits = harness.subscribeCommits(() =>
      runFork(
        Effect.gen(function* () {
          const song = yield* readSong;
          const current = yield* SubscriptionRef.get(view);
          if (JSON.stringify(song) === JSON.stringify(current.song)) return;
          yield* update({ song });
          yield* syncOutputs(song);
          // Edits are heard while playing: render the same bars again; the player continues where it is.
          const { playing, range } = current.transport;
          if (playing && range) {
            yield* player.load(renderSong(song, range, defaultPort(song)), range.loop);
            if (song.bpm !== current.song.bpm) yield* player.setBpm(song.bpm);
          }
        }),
      ),
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        unsubscribeView();
        unsubscribeCommits();
      }),
    );

    // The playhead and the MIDI ports, as the player reports them.
    yield* SubscriptionRef.changes(player.state).pipe(
      Stream.runForEach((p) =>
        SubscriptionRef.update(view, (v) => {
          const offset = v.transport.range ? (v.transport.range.fromBar - 1) * beatsPerBar(v.song) : 0;
          return {
            ...v,
            transport: { ...v.transport, playing: p.playing, beat: offset + p.beat, ports: p.ports, connected: p.connected },
          };
        }),
      ),
      Effect.forkScoped,
    );
    yield* SubscriptionRef.changes(mcp.extension).pipe(
      Stream.runForEach((extension) => Effect.sync(() => registry.install(extension))),
      Effect.forkScoped,
    );
    const describeServers = (servers: readonly ServerStatus[]) =>
      servers
        .map((s) => (s.connected ? `${s.name}: connected, ${s.tools} tools` : `${s.name}: not connected (${s.error ?? 'not tried yet'})`))
        .join('; ');
    for (const server of yield* SubscriptionRef.get(mcp.status)) {
      if (!server.connected) {
        yield* notice('warning', `MCP ${server.name}: ${server.error ?? 'not connected'}. It connects when it's running: before your next message, or now with /mcp.`);
      }
    }
    yield* player.errors.pipe(
      Stream.runForEach((e) => notice('error', e)),
      Effect.forkScoped,
    );

    const auth = yield* Effect.promise(() => models.checkAuth('openrouter'));
    if (auth === undefined) yield* notice('warning', 'Set OPENROUTER_API_KEY (in the environment or a .env file) so the assistant can answer.');
    const model = agentOf(conversation.value).model;
    if (model && !models.getModel(model.provider, model.modelId)) {
      yield* notice('warning', `The session's model ${model.provider}/${model.modelId} is not available; pick another with /model.`);
    }

    const watch = (submission: Submission) =>
      Effect.promise(() => submission.wait(context)).pipe(
        Effect.flatMap((settled) =>
          settled.status === 'unanswered' && settled.reason !== 'aborted'
            ? notice('error', `No answer: ${settled.reason}${settled.detail === undefined ? '' : ` ${JSON.stringify(settled.detail)}`}`)
            : Effect.void,
        ),
      );

    // Recovered work from an interrupted turn continues now.
    harness.resume();

    const play = (range: PlayRange) =>
      Effect.gen(function* () {
        const { song, transport } = yield* SubscriptionRef.get(view);
        const rendered = renderSong(song, range, defaultPort(song));
        if (rendered.length === 0) {
          return range.fromBar > 1 || range.toBar !== undefined
            ? `Nothing to play in bar ${range.fromBar}${range.toBar ? `-${range.toBar}` : ' onwards'}.`
            : 'Nothing to play yet: no pattern is placed in the arrangement.';
        }
        yield* update({ transport: { ...transport, range } });
        yield* player.load(rendered, range.loop);
        yield* player.play(song.bpm);
        const bpb = beatsPerBar(song);
        const last = range.fromBar - 1 + rendered.length / bpb;
        const what = `bar${last > range.fromBar ? `s ${range.fromBar}-${last}` : ` ${range.fromBar}`}${range.loop ? ', looping' : ''}`;
        const missing = missingOutputs(song, defaultPort(song), yield* SubscriptionRef.get(player.state));
        return missing.length
          ? `Playing ${what}, but these outputs are not connected: ${missing.join(', ')}. /ports lists the outputs there are.`
          : `Playing ${what}.`;
      });

    const ports = Effect.gen(function* () {
      const state = yield* player.scan;
      const { song } = yield* SubscriptionRef.get(view);
      return describePorts(song, defaultPort(song), state);
    });

    const api: StudioApi = {
      view,
      changes: SubscriptionRef.changes(view),
      submit: (text, whenBusy) =>
        // An app started since the last message brings its tools to this one.
        Effect.flatMap(Effect.andThen(mcp.ensure, SubscriptionRef.get(view)), ({ song }) =>
          Effect.tryPromise(() =>
            root.submit({ type: 'input', content: [{ type: 'text', text }, { type: 'text', text: songContext(song) }], whenBusy }, context),
          ),
        ).pipe(
          // Waiting for the answer must not hold up the next keystroke.
          Effect.flatMap((submission) => Effect.forkDetach(watch(submission))),
          Effect.asVoid,
          Effect.catch(fail),
        ),
      abort: Effect.tryPromise(() => root.abort(context)).pipe(Effect.catch(fail)),
      setModel: (ref) =>
        Effect.tryPromise(() => root.configure({ model: ref }, context)).pipe(
          Effect.flatMap(() => notice('info', `Model: ${ref.provider}/${ref.modelId}`)),
          Effect.catch(fail),
        ),
      play: (range) => play(range).pipe(Effect.tap((text) => notice('info', text))),
      stop: player.stop.pipe(Effect.as('Stopped.')),
      notify: notice,
      setPort: (want, track) =>
        Effect.gen(function* () {
          // A user's choice is a song edit like the agent's: saved with the song, undone with it.
          yield* Effect.tryPromise(() =>
            root.commit(
              (tx) =>
                applySongEdit(tx, root.id, (song) =>
                  track === undefined
                    ? Effect.sync(() => {
                        if (want) song.port = want;
                        else delete song.port;
                        return '';
                      })
                    : Effect.as(Effect.flatMap(findTrack(song, track), () => setTrack(song, track, { port: want })), ''),
                ),
              context,
            ),
          );
          // The commit listener syncs the outputs; read the new song, then look.
          const song = yield* readSong;
          yield* update({ song });
          yield* syncOutputs(song);
          const state = yield* player.scan;
          // An empty name sends a track back to the default output.
          const effective = want || defaultPort(song);
          const port = state.connected[effective];
          const who = track === undefined ? 'Tracks without their own output' : `Track ${track}`;
          const text = port
            ? `${who} ${track === undefined ? 'play' : 'plays'} to ${port}${want ? '' : ' (the default output)'}.`
            : `${who} will play to the first output matching "${effective}", but none does now. Outputs: ${state.ports.join(', ') || 'none'}.`;
          yield* notice(port ? 'info' : 'warning', text);
          return text;
        }).pipe(Effect.catch((e) => fail(e).pipe(Effect.as(e instanceof Error ? e.message : String(e))))),
      ports,
      mcp: mcp.connect(true).pipe(
        Effect.map((servers) => (servers.length ? describeServers(servers) : 'No MCP servers: add them to mcp.json in the data directory.')),
        Effect.tap((text) => notice('info', text)),
      ),
    };
    studio = api;
    return api;
  });

