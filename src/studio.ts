// The composing studio: one session's durable Harness, its root conversation
// and song, as one view the TUI renders and the few commands it may send.
//
// Nothing here handles recovery. Opening the Harness resumes whatever an
// earlier process left running, and the view shows it like any other work.

import type { AttachedReplicatedState } from '@earendil-works/chord';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  type AgentState,
  type Conversation,
  type ConversationId,
  type ConversationRecord,
  type ConversationView,
  createRegistry,
  type Cursor,
  type EntryId,
  type EntryRecord,
  Harness,
  type LiveState,
  type Submission,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { Context, Effect, Layer, PubSub, Stream, SubscriptionRef } from 'effect';
import { AppConfig, type ModelRef } from './config.ts';
import { type SessionError, Sessions, type Which } from './sessions.ts';
import { beatsPerBar, createPattern, emptySong, findPattern, findTrack, type Note, setTrack, type SongDraft, writeNotes } from './song.ts';
import { Models } from './models.ts';
import { applySongEdit, makeComposer, SONG_OPEN, SongDoc, songContext } from './tools.ts';
import { initialVersions, undoPoint, type VersionItem, versionLabel, VersionsDoc, type VersionsState, versionTree } from './versions.ts';
import { TitleDoc } from './catalog.ts';
import { McpServers, type ServerStatus } from './mcp.ts';
import { Player } from './player.ts';
import { describePorts, missingOutputs } from './ports.ts';
import { overdub, Take } from './recorder.ts';
import { type ClickPatch, describeClick } from './recorder.ts';
import { clickEvents, clickSettings, outputsOf, renderPattern, renderSong, SPEAKERS, withClick } from './render.ts';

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
  /** `title` is what the user named it (/name, --new), if anything. */
  readonly session: { readonly name: string; readonly file: string; readonly title?: string | undefined };
  readonly conversation: ConversationView;
  readonly song: SongDraft;
  readonly models: readonly ModelChoice[];
  readonly notices: readonly Notice[];
  readonly transport: Transport;
  /** The version shown and talked to, e.g. "v2 darker chorus". */
  readonly version: { readonly id: number; readonly label: string };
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
  /** The pattern looping on its own, instead of the song. */
  readonly pattern: string | null;
  /** Part of the name of the output tracks play to unless they name their own. */
  readonly defaultPort: string;
  /** Every MIDI output there is. */
  readonly ports: readonly string[];
  /** Each output asked for, and the port it is connected to or null. */
  readonly connected: Readonly<Record<string, string | null>>;
  /** While recording into a pattern: which, and whether the count-in is still going. */
  readonly recording: { readonly pattern: string; readonly countingIn: boolean; readonly pass: number } | null;
  /** MIDI inputs (keyboards) listened to for recording. */
  readonly inputs: readonly string[];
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
  /** Replace a pattern's notes: the pattern editor's edits, saved like any other. */
  readonly setPatternNotes: (id: string, notes: readonly Note[]) => Effect.Effect<void>;
  /** Loop one pattern on its own, on its track's sound: by id ("p3") or name, from `from` beats in. */
  readonly playPattern: (ref: string, from?: number) => Effect.Effect<string>;
  readonly stop: Effect.Effect<string>;
  /** Show a notice under the conversation. */
  readonly notify: (level: Notice['level'], text: string) => Effect.Effect<void>;
  /** Send a track, or every track without its own (no `track`), to the first output whose name contains `want`. */
  readonly setPort: (want: string, track?: number) => Effect.Effect<string>;
  /** Look for MIDI outputs now; the answer lists them and what plays to each. */
  readonly ports: Effect.Effect<string>;
  /**
   * Record what the keyboard plays into a pattern: it loops on its track's
   * sound, a bar of count-in first, and each pass adds what was played.
   * `quantize` snaps starts (0.25 for 16ths). /stop ends it.
   */
  readonly record: (ref: string, quantize?: number) => Effect.Effect<string>;
  /**
   * Record into a new, empty pattern: `bars` long (default 1), on `track`
   * (default the first track), named `name` (default "take N").
   */
  readonly recordNew: (options: { bars?: number; track?: number; name?: string; quantize?: number }) => Effect.Effect<string>;
  /** Reconnect every MCP server in mcp.json; the answer says which are connected. */
  readonly mcp: Effect.Effect<string>;
  /** Go back to before the last message, in a new version; the undone turn stays in the old one. */
  readonly undo: Effect.Effect<string>;
  /** Back to the version the last undo left. */
  readonly redo: Effect.Effect<string>;
  /** A copy of the current version to try something in, optionally named. */
  readonly fork: (name?: string) => Effect.Effect<string>;
  /**
   * The metronome click: when it sounds ("record", "always", "off"), and
   * where: the speakers, or MIDI on a channel of an output ("" for the played
   * track's); a speaker click's offset in ms. Saved with the song.
   */
  readonly setClick: (patch: ClickPatch) => Effect.Effect<string>;
  /** Give the session a name, shown in the footer and --resume, and taken by --session. */
  readonly rename: (title: string) => Effect.Effect<string>;
  /** Every version, as a tree. */
  readonly versions: Effect.Effect<readonly VersionItem[]>;
  readonly switchVersion: (id: number) => Effect.Effect<string>;
}

export class Studio extends Context.Service<Studio, StudioApi>()('ark/Studio') {
  static readonly layer = (which: Which): Layer.Layer<Studio, SessionError, AppConfig | Sessions | Player | McpServers | Models> =>
    Layer.effect(Studio, make(which));
}

const make = (which: Which) =>
  Effect.gen(function* () {
    const config = yield* AppConfig;
    const sessions = yield* Sessions;
    const session = yield* sessions.open(which);
    // A session made in this run and never used isn't kept, so it can't become the "latest" that
    // --continue opens. This runs after the Harness has closed (finalizers run in reverse order).
    let unused = false;
    yield* Effect.addFinalizer(() => (session.created && unused ? sessions.discard(session.file) : Effect.void));

    const models = yield* Models;
    const player = yield* Player;
    // The agent's play and stop tools call the studio's, which exist once the studio is built.
    let studio: StudioApi | undefined;
    /** The pattern being recorded into now, if a take is running: the agent must not interrupt it. */
    let recordingInto: () => string | undefined = () => undefined;
    const busyRecording = (what: string) => {
      const pattern = recordingInto();
      return pattern === undefined
        ? undefined
        : `The user is recording into ${pattern} on their keyboard right now, so I didn't ${what}: starting playback would end their take. Wait until they /stop.`;
    };
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const registry = createRegistry();
    registry.install(
      makeComposer({
        play: (range) => Promise.resolve(busyRecording("start playback")).then((busy) => busy ?? runPromise(studio!.play({ ...range, loop: range.loop }))),
        playPattern: (ref) => Promise.resolve(busyRecording(`play ${ref}`)).then((busy) => busy ?? runPromise(studio!.playPattern(ref))),
        stop: () => Promise.resolve(busyRecording('stop playback')).then((busy) => busy ?? runPromise(studio!.stop)),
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
    const readVersions = Effect.promise(async () => (await harness.snapshot(VersionsDoc, context)) ?? initialVersions(root.id));
    const writeVersions = (change: (state: VersionsState) => void) =>
      Effect.promise(() => harness.commit(async (tx) => change(await tx.doc(VersionsDoc)), context));
    // The version you were on, as you left it.
    let current: Conversation =
      (yield* Effect.promise(async () => {
        const { current: id } = (await harness.snapshot(VersionsDoc, context)) ?? { current: root.id };
        return id === root.id ? root : await harness.conversation(id as ConversationId, context);
      })) ?? root;
    let conversation: AttachedReplicatedState<ConversationView> = yield* Effect.promise(() => current.viewState(context));
    const readSong = Effect.promise(async () => (await harness.snapshot(SongDoc, current.id, context)) ?? emptySong());
    // Before the Harness closes: was anything done in this session? A message, a song, a name or a version.
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        if (!session.created) return;
        const anything =
          (await harness.snapshot(TitleDoc, context)) !== undefined ||
          (await harness.snapshot(VersionsDoc, context)) !== undefined ||
          (await harness.snapshot(SongDoc, root.id, context)) !== undefined ||
          (await root.entries({}, 50, undefined, context)).items.some((e) => e.kind === 'pi.user');
        unused = !anything;
      }),
    );

    /** Every version's conversation: owned ones (subagents) are not versions. */
    const allConversations = Effect.promise(async () => {
      const records: ConversationRecord[] = [];
      let cursor: Cursor | undefined;
      do {
        const page = await harness.commit((tx) => tx.scanConversations({}, 256, cursor), context);
        records.push(...page.items.filter((r) => r.owner === undefined));
        cursor = page.next;
      } while (cursor !== undefined);
      return records;
    });
    /** A conversation's visible entries, oldest first. */
    const entriesOf = (c: Conversation) =>
      Effect.promise(async () => {
        const all: EntryRecord[] = [];
        let cursor: Cursor | undefined;
        do {
          const page = await c.entries({}, 256, cursor, context);
          all.push(...page.items);
          cursor = page.next;
        } while (cursor !== undefined);
        return all.reverse();
      });
    const labelOf = (id: number) =>
      Effect.gen(function* () {
        const ids = (yield* allConversations).map((r) => r.id as number);
        return versionLabel(id, ids, (yield* readVersions).names);
      });

    if (session.created && which.kind === 'new' && which.name) {
      const title = which.name.trim();
      yield* Effect.promise(() => harness.commit(async (tx) => void ((await tx.doc(TitleDoc)).title = title), context));
    }
    const title = (yield* Effect.promise(() => harness.snapshot(TitleDoc, context)))?.title || undefined;
    const view = yield* SubscriptionRef.make<StudioView>({
      session: { name: session.name, file: session.file, title },
      conversation: conversation.value,
      song: yield* readSong,
      models: models.getModels().map((m) => ({
        provider: m.provider,
        modelId: m.id,
        name: m.name,
        variablePrice: m.cost.input < 0 || m.cost.output < 0,
      })),
      notices: [],
      transport: {
        playing: false,
        beat: 0,
        range: null,
        pattern: null,
        defaultPort: config.midiPort,
        ports: [],
        connected: {},
        recording: null,
        inputs: [],
      },
      version: { id: current.id, label: yield* labelOf(current.id) },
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
        // Never record what ark-tui itself plays: an input that is also an output (an IAC bus) is left alone.
        yield* player.excludeInputs(wants);
      });
    yield* syncOutputs((yield* SubscriptionRef.get(view)).song);

    let nextNotice = 1;
    const notice = (level: Notice['level'], text: string) =>
      SubscriptionRef.update(view, (v) => ({ ...v, notices: [...v.notices, { id: nextNotice++, level, text }].slice(-10) }));
    const fail = (e: unknown) => notice('error', e instanceof Error ? e.message : String(e));

    // Harness and Chord callbacks run outside any fiber; they hand their updates to this one.
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    report = (e) => runFork(notice('warning', e instanceof Error ? e.message : String(e)));
    let unsubscribeView = conversation.subscribe((value) => runFork(update({ conversation: value })));

    /** The track a pattern plays on alone (as renderPattern picks it), and the output that is. */
    const patternOutput = (song: SongDraft, patternId: string) => {
      const pattern = song.patterns.find((p) => p.id === patternId);
      const track = song.tracks.find((t) => t.number === pattern?.track) ?? song.tracks.find((t) => t.clips.some((c) => c.pattern === patternId));
      return track?.port ?? defaultPort(song);
    };
    /**
     * Where the click goes when it sounds: to the speakers (opening them the first
     * time), unless set to MIDI or the speakers can't play, then MIDI.
     */
    const resolveClick = (song: SongDraft, fallbackPort: string, sounding: boolean) =>
      Effect.gen(function* () {
        const wanted = clickSettings(song, fallbackPort);
        if (!sounding || wanted.out !== SPEAKERS) return { ...wanted, device: null as string | null, fellBack: null as string | null };
        const speakers = yield* player.speakers;
        if ('unavailable' in speakers) return { ...clickSettings(song, fallbackPort, false), device: null, fellBack: speakers.unavailable };
        yield* player.setClickOffset(wanted.offset);
        return { ...wanted, device: speakers.device, fellBack: null };
      });
    /** One pattern looping, with the click when recording (or always, if set so). */
    const renderLoop = (song: SongDraft, patternId: string, recording: boolean) =>
      Effect.gen(function* () {
        const rendered = renderPattern(song, patternId, defaultPort(song));
        const when = clickSettings(song, defaultPort(song)).when;
        const on = when === 'always' || (when === 'record' && recording);
        const click = yield* resolveClick(song, patternOutput(song, patternId), on);
        return { rendered: on ? withClick(rendered, clickEvents(song, rendered.length, click.out, click.channel)) : rendered, click };
      });
    /** Bars of the song, with the click if it is set to always sound. */
    const renderBars = (song: SongDraft, range: PlayRange) =>
      Effect.gen(function* () {
        const rendered = renderSong(song, range, defaultPort(song));
        const on = clickSettings(song, defaultPort(song)).when === 'always';
        const click = yield* resolveClick(song, defaultPort(song), on);
        return on ? withClick(rendered, clickEvents(song, rendered.length, click.out, click.channel, (range.fromBar - 1) * beatsPerBar(song))) : rendered;
      });

    /** A new song, from an edit or another version: show it, and play it if playing. */
    const songChanged = (song: SongDraft) =>
      Effect.gen(function* () {
        const before = yield* SubscriptionRef.get(view);
        if (JSON.stringify(song) === JSON.stringify(before.song)) return;
        yield* update({ song });
        yield* syncOutputs(song);
        // Heard while playing: render the same bars (or pattern) again; the player continues where it is.
        const { playing, range, pattern } = before.transport;
        if (playing && (range || pattern)) {
          const rendered = pattern ? (yield* renderLoop(song, pattern, before.transport.recording !== null)).rendered : yield* renderBars(song, range!);
          yield* player.load(rendered, pattern !== null || range!.loop);
          if (song.bpm !== before.song.bpm) yield* player.setBpm(song.bpm);
        }
      });
    // A song edit is its own commit; re-read the song after every commit.
    const unsubscribeCommits = harness.subscribeCommits(() => runFork(Effect.flatMap(readSong, songChanged)));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        unsubscribeView();
        unsubscribeCommits();
        conversation.dispose();
      }),
    );

    /** Show and talk to another version. */
    const switchTo = (next: Conversation) =>
      Effect.gen(function* () {
        const state = yield* Effect.promise(() => next.viewState(context));
        unsubscribeView();
        conversation.dispose();
        current = next;
        conversation = state;
        unsubscribeView = state.subscribe((value) => runFork(update({ conversation: value })));
        yield* writeVersions((v) => {
          v.current = next.id;
        });
        yield* update({ conversation: state.value, version: { id: next.id, label: yield* labelOf(next.id) } });
        yield* songChanged(yield* readSong);
      });
    const busy = Effect.map(SubscriptionRef.get(view), (v) => (v.conversation.docs['pi.live'] as LiveState | undefined)?.run !== undefined);
    const userText = (e: EntryRecord | undefined) => {
      const m = e?.model?.[0];
      if (m?.role !== 'user') return '';
      return typeof m.content === 'string' ? m.content : m.content.flatMap((b) => (b.type === 'text' && !b.text.startsWith(SONG_OPEN) ? [b.text] : [])).join(' ');
    };
    /** The user messages written in a version itself, after its fork point. */
    const ownMessages = (entries: readonly EntryRecord[], record: ConversationRecord | undefined) =>
      entries.filter((e) => e.kind === 'pi.user' && (record?.parent === undefined || e.id > record.parent.at)).map(userText);
    const recordOf = (id: number) => Effect.map(allConversations, (all) => all.find((r) => r.id === id));
    const conversationById = (id: number) =>
      Effect.promise(async () => (id === root.id ? root : await harness.conversation(id as ConversationId, context)));

    // The playhead and the MIDI ports, as the player reports them.
    yield* SubscriptionRef.changes(player.state).pipe(
      Stream.runForEach((p) =>
        SubscriptionRef.update(view, (v) => {
          const offset = v.transport.range && !v.transport.pattern ? (v.transport.range.fromBar - 1) * beatsPerBar(v.song) : 0;
          return {
            ...v,
            transport: { ...v.transport, playing: p.playing, beat: offset + p.beat, ports: p.ports, connected: p.connected, inputs: p.inputs },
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

    if (session.created && which.kind === 'new' && which.name) yield* notice('info', `New session "${which.name.trim()}".`);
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
        const rendered = yield* renderBars(song, range);
        if (rendered.length === 0) {
          return range.fromBar > 1 || range.toBar !== undefined
            ? `Nothing to play in bar ${range.fromBar}${range.toBar ? `-${range.toBar}` : ' onwards'}.`
            : 'Nothing to play yet: no pattern is placed in the arrangement.';
        }
        yield* update({ transport: { ...transport, range, pattern: null } });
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

    /** A warning when a pattern's track plays to an output that isn't connected (playing it would be silent). */
    const unheard = (song: SongDraft, patternId: string) =>
      Effect.gen(function* () {
        const pattern = song.patterns.find((p) => p.id === patternId);
        const track = song.tracks.find((t) => t.number === pattern?.track) ?? song.tracks.find((t) => t.clips.some((c) => c.pattern === patternId));
        const want = track?.port ?? defaultPort(song);
        const state = yield* SubscriptionRef.get(player.state);
        if (state.connected[want]) return '';
        const where = track ? `track ${track.number}` : 'no track';
        return ` But it plays on ${where} to "${want}", which isn't connected (outputs: ${state.ports.join(', ') || 'none'}), so you won't hear it: /port ${track ? `${track.number} ` : ''}<output> sends it somewhere you will.`;
      });

    const playPattern = (ref: string, from = 0) =>
      Effect.gen(function* () {
        const { song, transport } = yield* SubscriptionRef.get(view);
        const lower = ref.trim().toLowerCase();
        const pattern = song.patterns.find((p) => p.id === ref.trim()) ?? song.patterns.find((p) => p.name.toLowerCase() === lower);
        if (!pattern) return `No pattern "${ref}"; patterns: ${song.patterns.map((p) => `${p.id} (${p.name})`).join(', ') || 'none yet'}.`;
        // Already recording into it: the take goes on rather than restarting (which would end it).
        if (recordingInto() === pattern.id) return `Already recording into ${pattern.id}: keep playing. /stop ends the take.`;
        const { rendered } = yield* renderLoop(song, pattern.id, false);
        if (!pattern.notes.length) return `${pattern.id} "${pattern.name}" has no notes to play.`;
        yield* update({ transport: { ...transport, range: null, pattern: pattern.id } });
        yield* player.load(rendered, true);
        const start = Math.max(0, Math.min(from, pattern.lengthBeats - 1e-6));
        yield* player.play(song.bpm, start);
        return `Looping ${pattern.id} "${pattern.name}" on its own${start > 0 ? ` from beat ${Math.round(start * 1000) / 1000 + 1}` : ''}. /stop stops it.${yield* unheard(song, pattern.id)}`;
      });

    const ports = Effect.gen(function* () {
      const state = yield* player.scan;
      const { song } = yield* SubscriptionRef.get(view);
      return describePorts(song, defaultPort(song), state);
    });

    /** Patterns edited by hand since the last message, for the agent to hear about. */
    const handEdited = new Set<string>();

    /** Replace a pattern's notes, as a hand edit the agent will hear about. */
    const savePatternNotes = (id: string, notes: readonly Note[]) =>
      Effect.tryPromise(() =>
        current.commit(
          (tx) => applySongEdit(tx, current.id, (song) => Effect.as(writeNotes(song, id, notes.map((n) => ({ ...n })), 'replace'), '')),
          context,
        ),
      ).pipe(
        Effect.tap(() => Effect.sync(() => handEdited.add(id))),
        Effect.asVoid,
        Effect.catch(fail),
      );

    // Recording: takes being played in, by number, saved once a pass (each save re-renders the loop) and at
    // their end. A take ending as the next starts reports its end late: the number says which take it was.
    const takes = new Map<number, { pattern: string; take: Take; channel: number; track: string; warned: boolean; kept: number }>();
    let currentTake = 0;
    recordingInto = () => takes.get(currentTake)?.pattern;
    const setRecording = (recording: Transport['recording']) =>
      SubscriptionRef.update(view, (v) => ({ ...v, transport: { ...v.transport, recording } }));
    /**
     * Add a pass's notes to the pattern. The merge happens inside the save, on
     * the pattern as stored: the view can lag a save behind, and merging onto
     * it could drop the pass just before (or an edit made during the take).
     */
    const keep = (pattern: string, played: readonly Note[]) =>
      played.length === 0
        ? Effect.void
        : Effect.tryPromise(() =>
            current.commit(
              (tx) =>
                applySongEdit(tx, current.id, (song) =>
                  Effect.gen(function* () {
                    const p = yield* findPattern(song, pattern);
                    yield* writeNotes(song, pattern, overdub(p.notes, played), 'replace');
                    return '';
                  }),
                ),
              context,
            ),
          ).pipe(
            Effect.tap(() => Effect.sync(() => handEdited.add(pattern))),
            Effect.asVoid,
            Effect.catch(fail),
          );
    // Subscribed now, while the studio is built, so no take event can be published before anyone listens.
    const recordEvents = yield* player.subscribeRecords;
    yield* Effect.forever(
      Effect.flatMap(PubSub.take(recordEvents), (e) =>
        Effect.gen(function* () {
          const t = takes.get(e.take);
          if (!t) return;
          if (e.type === 'take') {
            t.take.add(e.data, e.beat);
            // You hear the synth slot on the keyboard's channel; the take plays back on the track's. Say so if they differ.
            const playedOn = (e.data[0] & 0x0f) + 1;
            if (!t.warned && (e.data[0] & 0xf0) === 0x90 && (e.data[2] ?? 0) > 0 && playedOn !== t.channel) {
              t.warned = true;
              yield* notice(
                'warning',
                `You're playing on channel ${playedOn}, but ${t.pattern} plays back on ${t.track}, channel ${t.channel}: set the keyboard to channel ${t.channel} to hear while you play what the take will sound like.`,
              );
            }
          }
          else if (e.type === 'pass') {
            const now = (yield* SubscriptionRef.get(view)).transport.recording;
            if (e.take === currentTake) yield* setRecording({ pattern: t.pattern, countingIn: false, pass: (now?.countingIn ? 0 : (now?.pass ?? 0)) + 1 });
            const played = t.take.collect();
            t.kept += played.length;
            yield* keep(t.pattern, played);
          } else {
            takes.delete(e.take);
            if (e.take === currentTake) yield* setRecording(null);
            const played = t.take.finish(e.beat);
            t.kept += played.length;
            yield* keep(t.pattern, played);
            // Always say how a take ended, so it's clear whether anything was captured.
            yield* notice(
              t.kept ? 'info' : 'warning',
              t.kept
                ? `Recording into ${t.pattern} stopped: kept ${t.kept} note${t.kept === 1 ? '' : 's'}.`
                : `Recording into ${t.pattern} stopped with nothing played${e.beat < 0 ? ' (it ended during the count-in)' : ''}.`,
            );
          }
        }),
      ),
    ).pipe(Effect.forkScoped);

    // Quitting mid-take: stop it and give its end a moment to be saved, before the Harness closes.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        if (!takes.size) return;
        yield* player.stop;
        for (let i = 0; i < 25 && takes.size; i++) yield* Effect.sleep('20 millis');
      }),
    );

    const record = (ref: string, quantize?: number) =>
      Effect.gen(function* () {
        const { song, transport } = yield* SubscriptionRef.get(view);
        const lower = ref.trim().toLowerCase();
        const pattern = song.patterns.find((p) => p.id === ref.trim()) ?? song.patterns.find((p) => p.name.toLowerCase() === lower);
        if (!pattern) return `No pattern "${ref}"; patterns: ${song.patterns.map((p) => `${p.id} (${p.name})`).join(', ') || 'none yet'}.`;
        if (recordingInto() === pattern.id) return `Already recording into ${pattern.id}: keep playing. /stop ends the take.`;
        // A take already going ends as this one starts (the clock thread reports it), keeping what it has.
        const bar = beatsPerBar(song);
        const countIn = Math.min(bar, pattern.lengthBeats);
        currentTake += 1;
        // The track the pattern plays back on, as renderPattern picks it.
        const track = song.tracks.find((t) => t.number === pattern.track) ?? song.tracks.find((t) => t.clips.some((c) => c.pattern === pattern.id));
        takes.set(currentTake, {
          pattern: pattern.id,
          take: new Take({ length: pattern.lengthBeats, quantize }),
          channel: track?.channel ?? 1,
          track: track ? `track ${track.number} (${track.name})` : 'the default output',
          warned: false,
          kept: 0,
        });
        yield* update({ transport: { ...transport, range: null, pattern: pattern.id, recording: { pattern: pattern.id, countingIn: true, pass: 0 } } });
        const { rendered, click } = yield* renderLoop(song, pattern.id, true);
        yield* player.load(rendered, true);
        yield* player.play(song.bpm, pattern.lengthBeats - countIn, currentTake);
        const inputs = transport.inputs.length ? `from ${transport.inputs.join(', ')}` : 'but no keyboard is connected';
        const state = yield* SubscriptionRef.get(player.state);
        const midiClick = `a rim on channel ${click.channel} of ${state.connected[click.out] ?? `"${click.out}" (not connected)`}${click.channel === 10 ? ', so a drum sound there plays it' : ''}`;
        const clickText =
          click.when === 'off'
            ? ' No click (/click record turns it on).'
            : click.device
              ? ` Click through ${click.device}; /click changes it.`
              : click.fellBack
                ? ` The speakers can't play the click (${click.fellBack}), so it's ${midiClick}.`
                : ` Click: ${midiClick}; /click changes it.`;
        return `Recording into ${pattern.id} "${pattern.name}" ${inputs}: ${countIn === bar ? 'a bar' : `${countIn} beats`} of count-in, then each pass adds what you play${quantize ? `, snapped to ${quantize === 0.25 ? '16ths' : quantize === 0.5 ? '8ths' : `${quantize} beats`}` : ''}. /stop ends it.${clickText}${yield* unheard(song, pattern.id)}`;
      });

    const api: StudioApi = {
      view,
      changes: SubscriptionRef.changes(view),
      submit: (text, whenBusy) =>
        // An app started since the last message brings its tools to this one.
        Effect.flatMap(Effect.andThen(mcp.ensure, SubscriptionRef.get(view)), ({ song }) => {
          const edited = [...handEdited];
          handEdited.clear();
          return Effect.tryPromise(() =>
            current.submit({ type: 'input', content: [{ type: 'text', text }, { type: 'text', text: songContext(song, edited) }], whenBusy }, context),
          );
        }).pipe(
          // Waiting for the answer must not hold up the next keystroke.
          Effect.flatMap((submission) => Effect.forkDetach(watch(submission))),
          Effect.asVoid,
          Effect.catch(fail),
        ),
      abort: Effect.tryPromise(() => current.abort(context)).pipe(Effect.catch(fail)),
      setModel: (ref) =>
        Effect.tryPromise(() => current.configure({ model: ref }, context)).pipe(
          Effect.flatMap(() => notice('info', `Model: ${ref.provider}/${ref.modelId}`)),
          Effect.catch(fail),
        ),
      play: (range) => play(range).pipe(Effect.tap((text) => notice('info', text))),
      setPatternNotes: savePatternNotes,
      record: (ref, quantize) => record(ref, quantize).pipe(Effect.tap((text) => notice('info', text))),
      recordNew: (options) =>
        Effect.gen(function* () {
          const { song } = yield* SubscriptionRef.get(view);
          const track = options.track ?? [...song.tracks].sort((a, b) => a.number - b.number)[0]?.number;
          const takes = song.patterns.filter((p) => /^take \d+$/.test(p.name)).map((p) => Number(p.name.slice(5)));
          const name = options.name?.trim() || `take ${Math.max(0, ...takes) + 1}`;
          // The empty pattern, made like any other edit; its id comes back from the commit.
          const id = yield* Effect.tryPromise({
            try: () =>
              current.commit(
                (tx) =>
                  applySongEdit(tx, current.id, (s) =>
                    Effect.map(createPattern(s, { name, lengthBeats: (options.bars ?? 1) * beatsPerBar(s), notes: [], track }), (p) => p.id),
                  ),
                context,
              ),
            catch: (e) => (e instanceof Error ? e : new Error(String(e))),
          });
          return yield* record(id, options.quantize);
        }).pipe(
          Effect.catch((e) => Effect.succeed(`Couldn't make the pattern: ${e.message}.`)),
          Effect.tap((text) => notice(text.startsWith("Couldn't") ? 'warning' : 'info', text)),
        ),
      playPattern: (ref, from) => playPattern(ref, from).pipe(Effect.tap((text) => notice('info', text))),
      stop: player.stop.pipe(Effect.as('Stopped.')),
      notify: notice,
      setPort: (want, track) =>
        Effect.gen(function* () {
          // A user's choice is a song edit like the agent's: saved with the song, undone with it.
          yield* Effect.tryPromise(() =>
            current.commit(
              (tx) =>
                applySongEdit(tx, current.id, (song) =>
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
      undo: Effect.gen(function* () {
        if (yield* busy) return 'The agent is still working: wait for it, or press esc, then undo.';
        const entries = yield* entriesOf(current);
        const at = undoPoint(entries);
        if (at === undefined) return 'Nothing to undo.';
        const undone = userText(entries.findLast((e) => e.kind === 'pi.user'));
        // Undoing again from a version undo made, with nothing written in it, forks from its parent,
        // so repeated undos don't leave a chain of empty versions.
        const record = yield* recordOf(current.id);
        const base =
          record?.parent && ownMessages(entries, record).length === 0 ? ((yield* conversationById(record.parent.conversationId)) ?? current) : current;
        // Undoing the first message starts afresh: a new conversation with the same model, and an empty song.
        const { model, thinkingLevel } = agentOf((yield* SubscriptionRef.get(view)).conversation);
        const fork = yield* Effect.promise(() =>
          at === 'start'
            ? harness.createConversation({ ownership: { kind: 'ownerless' }, agent: { ...(model ? { model } : {}), ...(thinkingLevel ? { thinkingLevel } : {}) } }, context)
            : base.fork(at as EntryId, { ownership: { kind: 'ownerless' } }, context),
        );
        const from = current.id;
        yield* writeVersions((v) => {
          v.undoneFrom[String(fork.id)] = from;
        });
        yield* switchTo(fork);
        return `Undid "${undone}". /redo brings it back.`;
      }).pipe(Effect.tap((text) => notice('info', text))),
      redo: Effect.gen(function* () {
        if (yield* busy) return 'The agent is still working: wait for it, or press esc, then redo.';
        const from = (yield* readVersions).undoneFrom[String(current.id)];
        if (from === undefined) return 'Nothing to redo.';
        if (ownMessages(yield* entriesOf(current), yield* recordOf(current.id)).length > 0) {
          return `You've carried on since the undo, so redo would leave that behind; /versions switches to ${yield* labelOf(from)}.`;
        }
        const target = yield* conversationById(from);
        if (!target) return 'Nothing to redo.';
        yield* switchTo(target);
        return `Redid. Now on ${yield* labelOf(target.id)}.`;
      }).pipe(Effect.tap((text) => notice('info', text))),
      fork: (name) =>
        Effect.gen(function* () {
          if (yield* busy) return 'The agent is still working: wait for it, or press esc, then fork.';
          const entries = yield* entriesOf(current);
          const head = entries.at(-1);
          if (!head) return 'Nothing to fork yet.';
          const was = yield* labelOf(current.id);
          const fork = yield* Effect.promise(() => current.fork(head.id, { ownership: { kind: 'ownerless' } }, context));
          if (name?.trim()) {
            yield* writeVersions((v) => {
              v.names[String(fork.id)] = name.trim();
            });
          }
          yield* switchTo(fork);
          return `Now on ${yield* labelOf(fork.id)}, a copy of ${was}. Changes here leave ${was} as it is; /versions switches back.`;
        }).pipe(Effect.tap((text) => notice('info', text))),
      versions: Effect.gen(function* () {
        const records = yield* allConversations;
        const infos = yield* Effect.forEach(records, (r) =>
          Effect.gen(function* () {
            const c = yield* conversationById(r.id);
            const entries = c ? yield* entriesOf(c) : [];
            return { id: r.id as number, parent: r.parent, ownMessages: ownMessages(entries, r) };
          }),
        );
        return versionTree(infos, { ...(yield* readVersions), current: current.id });
      }),
      setClick: (patch) =>
        Effect.gen(function* () {
          // Nothing asked: say what it is, without writing it into the song.
          if (!Object.keys(patch).length) return describeClick((yield* SubscriptionRef.get(view)).song.click ?? { when: 'record', channel: 10 });
          const text = yield* Effect.tryPromise({
            try: () =>
              current.commit(
                (tx) =>
                  applySongEdit(tx, current.id, (song) =>
                    Effect.sync(() => {
                      const next = { ...(song.click ?? { when: 'record' as const, channel: 10 }) };
                      if (patch.when) next.when = patch.when;
                      if (patch.to) next.to = patch.to;
                      if (patch.channel !== undefined) next.channel = patch.channel;
                      if (patch.offset !== undefined) next.offset = patch.offset;
                      if (patch.port !== undefined) {
                        if (patch.port.trim()) next.port = patch.port.trim();
                        else delete next.port;
                      }
                      song.click = next;
                      return describeClick(next);
                    }),
                  ),
                context,
              ),
            catch: (e) => (e instanceof Error ? e : new Error(String(e))),
          });
          return text;
        }).pipe(
          Effect.catch((e) => Effect.succeed(e.message)),
          Effect.tap((text) => notice('info', text)),
        ),
      rename: (title) =>
        Effect.gen(function* () {
          const name = title.trim();
          if (!name) return `This session is "${(yield* SubscriptionRef.get(view)).session.title ?? session.name}". /name followed by a name renames it.`;
          yield* Effect.promise(() => harness.commit(async (tx) => void ((await tx.doc(TitleDoc)).title = name), context));
          yield* SubscriptionRef.update(view, (v) => ({ ...v, session: { ...v.session, title: name } }));
          return `Named this session "${name}". --session "${name}" opens it.`;
        }).pipe(Effect.tap((text) => notice('info', text))),
      switchVersion: (id) =>
        Effect.gen(function* () {
          if (id === current.id) return `Already on ${yield* labelOf(id)}.`;
          if (yield* busy) return 'The agent is still working: wait for it, or press esc, then switch.';
          const target = yield* conversationById(id);
          if (!target) return `There is no version ${id}.`;
          yield* switchTo(target);
          return `Now on ${yield* labelOf(id)}.`;
        }).pipe(Effect.tap((text) => notice('info', text))),
    };
    studio = api;
    return api;
  });

