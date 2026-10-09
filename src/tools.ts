// The agent's composing tools and system prompt, as one pi-durable extension.
//
// The song is a rewindable document of the conversation: forking a
// conversation forks the song as it was at that point. Every tool input is an
// Effect Schema. Its JSON Schema is what the model sees, and decoding with the
// schema is the final check before the edit runs.
//
// An edit runs on a copy of the song, is validated, and is committed together
// with a memo of its answer under the call's task. A call interrupted by a
// crash replays safely: if its commit landed, the replay finds the memo and
// answers the same way without editing twice.

import { Type } from '@earendil-works/pi-ai';
import { defineDoc, defineExtension, defineTool, GenerationTask, hook, section } from '@earendil-works/pi-durable';
import { dropEarlierReasoning } from './reasoning.ts';
import type { ConversationId, TaskId, ToolExecutionApi } from '@earendil-works/pi-durable';
import { Effect, Result, Schema } from 'effect';
import { clearAutomation, describeAutomation, moveClip, setAutomation } from './automation.ts';
import { DRUM_NAMES, GM_DRUM_KITS, findSounds, soundName } from './gm.ts';
import { STRUM_PATTERNS, strum } from './guitar.ts';
import {
  Bar,
  Beats,
  Channel,
  Length,
  Midi7,
  buildNotes,
  createPattern,
  deletePattern,
  describePattern,
  describeSong,
  editPattern,
  emptySong,
  findPattern,
  isDrumPattern,
  isDrumTrack,
  placePattern,
  removeClips,
  setTrack,
  validateSong,
  writeNotes,
  type NotesInput,
  type SongDraft,
  type SongError,
} from './song.ts';

export const SongDoc = defineDoc<SongDraft>({
  kind: 'ark.song',
  version: 1,
  scope: 'conversation',
  history: 'rewindable',
  fork: 'asOf',
  initial: emptySong,
});

/** The answer of an edit that committed, kept with its task so a replay does not edit twice. */
const Applied = defineDoc<{ done: boolean; text: string }>({
  kind: 'ark.applied',
  version: 1,
  scope: 'task',
  initial: () => ({ done: false, text: '' }),
});

// ---------------------------------------------------------------- the tool helper

interface SongToolSpec<S extends Schema.Codec<any, any, never, never>> {
  readonly name: string;
  readonly description: string;
  readonly input: S;
  /** Reads never change the song. */
  readonly read?: boolean;
  readonly run: (song: SongDraft, input: S['Type']) => Effect.Effect<string, SongError>;
}

/**
 * JSON Schema for the model, from the canonical JSON form of an input schema.
 * Providers require an object schema. Effect renders an empty Struct, a tool
 * without inputs, as "anything but null", so that becomes an empty object.
 */
function parametersOf(input: Schema.Top) {
  let schema = Schema.toJsonSchemaDocument(input).schema as Record<string, unknown>;
  if (schema.type !== 'object') {
    if (!(input.ast._tag === 'Objects' && input.ast.propertySignatures.length === 0)) {
      throw new Error(`a tool's input must be a Struct, got ${JSON.stringify(schema)}`);
    }
    schema = { type: 'object', properties: {}, additionalProperties: false };
  }
  return Type.Unsafe<Record<string, unknown>>(schema);
}

function songTool<S extends Schema.Codec<any, any, never, never>>(spec: SongToolSpec<S>) {
  return defineTool({
    name: spec.name,
    description: spec.description,
    parameters: parametersOf(spec.input),
    replay: 'safe',
    // Edits in one round build on each other ("create a pattern, then place it"), so they run in order.
    executionMode: 'sequential',
    execute: async (args, api, context) => {
      const input = Schema.decodeUnknownResult(Schema.toCodecJson(spec.input))(args);
      if (Result.isFailure(input)) throw new Error(`invalid input for ${spec.name}: ${input.failure.message}`);
      // A SongError thrown in the commit discards it and becomes an error result the model can act on.
      const text = await api.commit((tx) => commitEdit(tx, api.conversationId, api.taskId, spec, input.success), context);
      return { content: [{ type: 'text', text }] };
    },
  });
}

export type Tx = Parameters<Parameters<ToolExecutionApi['commit']>[0]>[0];

async function commitEdit<S extends Schema.Codec<any, any, never, never>>(
  tx: Tx,
  conversationId: ConversationId,
  taskId: TaskId,
  spec: SongToolSpec<S>,
  input: S['Type'],
): Promise<string> {
  const memo = await tx.doc(Applied, taskId);
  if (memo.done) return memo.text;
  const text = await applySongEdit(tx, conversationId, (song) => spec.run(song, input), spec.read);
  if (!spec.read) {
    memo.done = true;
    memo.text = text;
  }
  return text;
}

/**
 * Run an edit on a copy of the conversation's song inside a commit, check the
 * result, and write it back. A failed edit throws its message and changes nothing.
 */
export async function applySongEdit(
  tx: Tx,
  conversationId: ConversationId,
  run: (song: SongDraft) => Effect.Effect<string, SongError>,
  read = false,
): Promise<string> {
  const draft = await tx.doc(SongDoc, conversationId);
  const working: SongDraft = JSON.parse(JSON.stringify(draft));
  const result = Effect.runSync(Effect.result(run(working).pipe(Effect.tap(() => (read ? Effect.void : validateSong(working))))));
  if (Result.isFailure(result)) throw new Error(result.failure.message);
  if (!read) replaceContents(draft, working);
  return result.success;
}

function replaceContents(draft: Record<string, unknown>, next: Record<string, unknown>) {
  for (const key of Object.keys(draft)) if (!(key in next)) delete draft[key];
  Object.assign(draft, next);
}

// ---------------------------------------------------------------- inputs

const describe = <S extends Schema.Top>(s: S, description: string) => s.annotate({ description }) as S;
const opt = <S extends Schema.Top>(s: S, description: string) => Schema.optional(describe(s, description));

const NoteIn = Schema.Struct({
  pitch: describe(Schema.Union([Schema.String, Midi7]), 'Pitch name like C4, F#3, Bb2 (C4 is middle C), a drum name like kick, or a MIDI number'),
  start: describe(Beats, 'Start in beats from the start of the pattern'),
  duration: describe(Length, 'Length in beats'),
  velocity: opt(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 127 })), 'Loudness 1-127'),
});

const ChordIn = Schema.Struct({
  symbol: describe(Schema.String, 'Chord symbol: C, Am, G7, Fmaj7, Dm7, Bdim, Esus4, C/E ...'),
  beats: describe(Length, 'How many beats the chord lasts'),
});

const DrumRowIn = Schema.Struct({
  sound: describe(Schema.String, `Drum: ${DRUM_NAMES.join(', ')}`),
  steps: describe(Schema.String, 'One character per step from beat 0: x hit, X accent, o ghost, . rest; | and spaces are ignored. "x...x...x...x..." is four on the floor in 16ths'),
});

const GuitarIn = Schema.Struct({
  chords: describe(Schema.Array(ChordIn), 'The chords to strum, end to end from beat 0'),
  pattern: opt(
    Schema.String,
    `A strum pattern: ${Object.entries(STRUM_PATTERNS).map(([name, p]) => `${name} (${p.steps}: ${p.about})`).join('; ')}. Or your own steps, one per step: D down, U up, d/u short choked strokes, x muted ghost strum, . rest. Default folk`,
  ),
  stepBeats: opt(Length, 'Beats per step of your own steps (default 0.5, 8ths; 0.25 for 16ths)'),
  strength: opt(Schema.Literals(['soft', 'medium', 'hard']), 'How hard: soft strums sweep slower and quieter, hard ones fast and loud (default medium)'),
  capo: opt(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9 })), 'Capo fret: chords keep their names and sound where written; shapes are chosen above the capo'),
  upStrings: opt(Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 6 })), 'How many top strings an upstroke catches (default 4)'),
  humanize: opt(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 2 })), '0 machine-tight, 1 a player (default), 2 loose'),
});

/** Notes from the notes inputs, plus a strummed guitar part; `strummed` names its shapes. */
const notesFrom = (song: SongDraft, input: NotesInput & { guitar?: typeof GuitarIn.Type | undefined }) =>
  Effect.gen(function* () {
    const notes = yield* buildNotes(input);
    if (!input.guitar) return { notes, strummed: undefined };
    const guitar = yield* strum(input.guitar, song.bpm);
    const named = input.guitar.pattern && STRUM_PATTERNS[input.guitar.pattern] ? `${input.guitar.pattern} (${STRUM_PATTERNS[input.guitar.pattern].steps})` : input.guitar.pattern ?? 'folk (D.DU.UDU)';
    const strummed = `Strummed ${guitar.shapes.join(', ')}${input.guitar.capo ? ` with a capo at ${input.guitar.capo}` : ''}, ${named}, ${input.guitar.strength ?? 'medium'}.`;
    return { notes: [...notes, ...guitar.notes].sort((a, b) => a.start - b.start || a.pitch - b.pitch), strummed };
  });

const NotesFields = {
  guitar: opt(
    GuitarIn,
    'A strummed acoustic guitar part: real chord shapes, each strum a sweep across the strings with accents, ghost strums and ringing strings. Use this, not chords, for guitar.',
  ),
  drums: opt(Schema.Array(DrumRowIn), 'Drum grid, one row per drum; for drum tracks'),
  stepBeats: opt(Length, 'Length of a drum grid step in beats (default 0.25, a 16th note)'),
  notes: opt(Schema.Array(NoteIn), 'Notes to write'),
  chords: opt(Schema.Array(ChordIn), 'A chord progression, laid end to end from beat 0'),
  octave: opt(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 })), 'Octave of the chord roots (default 4)'),
  velocity: opt(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 127 })), 'Default loudness (default 90)'),
  voiceLeading: opt(Schema.Boolean, 'Invert chords to move smoothly between them (default true)'),
};

const PatternRef = describe(Schema.String, 'Pattern id (p1) or name');
const TrackNumber = describe(Bar, 'Track number, from 1');

// ---------------------------------------------------------------- tools

const getSong = songTool({
  name: 'get_song',
  description: 'The song overview: tempo, tracks with their sounds and clips, and patterns.',
  input: Schema.Struct({}),
  read: true,
  run: (song) => Effect.succeed(describeSong(song)),
});

const getPattern = songTool({
  name: 'get_pattern',
  description: "A pattern's notes, grouped by the beat they start on.",
  input: Schema.Struct({ pattern: PatternRef }),
  read: true,
  run: (song, { pattern }) => Effect.map(findPattern(song, pattern), (p) => describePattern(p, isDrumPattern(song, p))),
});

const findSound = songTool({
  name: 'find_sound',
  description: 'Search the General MIDI sounds by words, e.g. "pad", "synth bass", "strings", "drums". Returns program numbers for set_track.',
  input: Schema.Struct({ query: describe(Schema.String, 'Words to match against sound and family names') }),
  read: true,
  run: (_, { query }) => {
    const lines = findSounds(query).map((h) => `${h.program}: ${h.name} (${h.family})`);
    if (/drum|kit|beat|percussion/i.test(query)) {
      lines.unshift(
        `Drum kits (set_track with drums: true and one of these programs): ${Object.entries(GM_DRUM_KITS).map(([p, n]) => `${p}: ${n}`).join(', ')}`,
      );
    }
    return Effect.succeed(lines.length ? lines.join('\n') : `No sound matches "${query}".`);
  },
});

const setSong = songTool({
  name: 'set_song',
  description: 'Change the song name, tempo, key or time signature.',
  input: Schema.Struct({
    name: opt(Schema.String, 'Song name'),
    bpm: opt(Schema.Finite.check(Schema.isBetween({ minimum: 20, maximum: 400 })), 'Tempo in beats per minute'),
    key: opt(Schema.String, 'Key, e.g. "C major" or "A minor"'),
    beatsPerBar: opt(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 })), 'Time signature top number'),
    port: opt(Schema.String, 'The default MIDI output, for tracks without their own: part of its name from list_midi_ports'),
  }),
  run: (song, input) =>
    Effect.sync(() => {
      if (input.name !== undefined) song.name = input.name;
      if (input.bpm !== undefined) song.bpm = input.bpm;
      if (input.key !== undefined) song.key = input.key;
      if (input.beatsPerBar !== undefined) song.timeSignature.beats = input.beatsPerBar;
      if (input.port !== undefined) song.port = input.port;
      return describeSong(song).split('\n')[0];
    }),
});

const setTrackTool = songTool({
  name: 'set_track',
  description:
    'Create a track or change one: its sound (a General MIDI program; use find_sound), name, MIDI channel or output. A new track takes the next free channel and sends no program change until you give it a program. For drums, set drums: true; the program then picks the drum kit.',
  input: Schema.Struct({
    track: TrackNumber,
    drums: opt(Schema.Boolean, 'Make this a drum track (MIDI channel 10), or a melodic one again with false'),
    port: opt(Schema.String, 'The MIDI output this track plays to: part of its name from list_midi_ports, e.g. "microfreak"; "" for the default output'),
    program: opt(Midi7, 'General MIDI program 0-127; on a drum track, the kit (0 Standard, 25 TR-808 ...)'),
    sendProgram: opt(
      Schema.Boolean,
      'false: send no program change, so the device keeps its own sound (for hardware and synths with their own patches); true: send the program again',
    ),
    name: opt(Schema.String, 'Track name'),
    channel: opt(Channel, 'MIDI channel 1-16'),
  }),
  run: (song, { track, ...patch }) =>
    Effect.map(setTrack(song, track, patch), (t) =>
      (isDrumTrack(t)
        ? `Track ${t.number} "${t.name}" is a drum track: ${soundName(t)} on channel ${t.channel}`
        : t.program === undefined
          ? `Track ${t.number} "${t.name}" sends no program change, so the device keeps its own sound, on channel ${t.channel}`
          : `Track ${t.number} "${t.name}" plays ${soundName(t)} (program ${t.program}) on channel ${t.channel}`) +
      (t.port ? ` of the output matching "${t.port}".` : '.'),
    ),
});

const createPatternTool = songTool({
  name: 'create_pattern',
  description:
    'Create a pattern of notes. Give notes, a chord progression, or both. A pattern is not in the arrangement until place_pattern puts it there; give a track to say which track it is written for.',
  input: Schema.Struct({
    name: describe(Schema.String, 'Short descriptive name, e.g. "pad chords verse"'),
    lengthBeats: describe(Length, 'Length in beats; one 4/4 bar is 4'),
    track: opt(Bar, 'The track this pattern is for'),
    ...NotesFields,
  }),
  run: (song, input) =>
    Effect.gen(function* () {
      const { notes, strummed } = yield* notesFrom(song, input);
      const pattern = yield* createPattern(song, { name: input.name, lengthBeats: input.lengthBeats, notes, track: input.track });
      // A strum is every string of every stroke: name its shapes instead of listing hundreds of notes.
      return strummed
        ? `Created ${pattern.id} "${pattern.name}" · ${pattern.lengthBeats} beats · ${pattern.notes.length} notes. ${strummed}`
        : `Created ${describePattern(pattern, isDrumPattern(song, pattern))}`;
    }),
});

const writeNotesTool = songTool({
  name: 'write_notes',
  description: "Replace a pattern's notes, or add to them, from notes and/or a chord progression.",
  input: Schema.Struct({
    pattern: PatternRef,
    mode: describe(Schema.Literals(['replace', 'add']), 'replace the notes, or add to them'),
    ...NotesFields,
  }),
  run: (song, input) =>
    Effect.gen(function* () {
      const { notes, strummed } = yield* notesFrom(song, input);
      const pattern = yield* writeNotes(song, input.pattern, notes, input.mode);
      return strummed
        ? `Updated ${pattern.id} "${pattern.name}" · ${pattern.lengthBeats} beats · ${pattern.notes.length} notes. ${strummed}`
        : `Updated ${describePattern(pattern, isDrumPattern(song, pattern))}`;
    }),
});

const editPatternTool = songTool({
  name: 'edit_pattern',
  description: 'Rename a pattern, change its length, or assign it to a track.',
  input: Schema.Struct({
    pattern: PatternRef,
    name: opt(Schema.String, 'New name'),
    lengthBeats: opt(Length, 'New length in beats'),
    track: opt(Bar, 'Assign the pattern to this track'),
  }),
  run: (song, { pattern, ...patch }) =>
    Effect.map(editPattern(song, pattern, patch), (p) => `${p.id} "${p.name}" · ${p.lengthBeats} beats${p.track !== undefined ? ` · for track ${p.track}` : ''}`),
});

const placePatternTool = songTool({
  name: 'place_pattern',
  description:
    'Put a pattern in the arrangement on a track starting at a bar (bars count from 1). It replaces clips it overlaps on that track. With more bars than the pattern, it loops.',
  input: Schema.Struct({
    pattern: PatternRef,
    bar: describe(Bar, 'First bar, from 1'),
    track: opt(Bar, "Track number; defaults to the pattern's track"),
    bars: opt(Bar, "How many bars it plays; defaults to the pattern's length"),
  }),
  run: (song, input) =>
    Effect.map(placePattern(song, input), ({ track, clip, pattern }) => {
      const last = clip.bar + clip.bars - 1;
      return `Placed ${pattern.id} "${pattern.name}" on track ${track.number} at bar ${clip.bar}${last > clip.bar ? `-${last}` : ''}.`;
    }),
});

const removeClipsTool = songTool({
  name: 'remove_clips',
  description: 'Remove what plays on a track in a range of bars. The patterns themselves are kept.',
  input: Schema.Struct({
    track: TrackNumber,
    fromBar: describe(Bar, 'First bar'),
    toBar: opt(Bar, 'Last bar (default: fromBar)'),
  }),
  run: (song, input) => Effect.map(removeClips(song, input.track, input.fromBar, input.toBar), (n) => `Removed ${n} clip(s).`),
});

// ---------------------------------------------------------------- automation

const PointIn = Schema.Struct({
  bar: describe(Bar, 'Bar, from 1'),
  beat: opt(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1)), 'Beat in the bar, from 1 (default 1); fractions are fine'),
  value: describe(Midi7, 'CC value 0-127'),
});

const setAutomationTool = songTool({
  name: 'set_automation',
  description:
    "Change a MIDI CC over time on a track, e.g. a filter sweep or a resonance rise: a straight line through the points, then it holds. It belongs to the clips it plays over (moving a clip takes it along; other places the pattern plays don't get it), and a ramp over several clips is split between them. It replaces what that CC did there before. Values are CC 0-127; see the guide for turning a synth parameter into a CC.",
  input: Schema.Struct({
    track: TrackNumber,
    cc: describe(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 119 })), 'CC number 0-119'),
    label: opt(Schema.String, 'What it drives, e.g. "resonance"'),
    points: describe(Schema.Array(PointIn), 'Where the value is what: two points make a ramp, e.g. bar 2 → 64 and bar 6 → 127'),
  }),
  run: (song, input) => setAutomation(song, input),
});

const clearAutomationTool = songTool({
  name: 'clear_automation',
  description: 'Remove automation from a track: one CC or all, in a range of bars or everywhere.',
  input: Schema.Struct({
    track: TrackNumber,
    cc: opt(Schema.Int, 'Only this CC'),
    fromBar: opt(Bar, 'First bar'),
    toBar: opt(Bar, 'Last bar'),
  }),
  run: (song, input) => clearAutomation(song, input),
});

const getAutomationTool = songTool({
  name: 'get_automation',
  description: "The automation on a track (or every track): each clip's lanes with their points in song bars and beats.",
  input: Schema.Struct({ track: opt(Bar, 'Only this track') }),
  read: true,
  run: (song, { track }) => Effect.succeed(describeAutomation(song, track)),
});

const moveClipTool = songTool({
  name: 'move_clip',
  description: 'Move the clip playing at a bar on a track to another bar or track, or change how many bars it plays, keeping its automation. Use this to move things in the arrangement.',
  input: Schema.Struct({
    track: TrackNumber,
    bar: describe(Bar, 'A bar the clip plays in'),
    toBar: opt(Bar, 'New first bar'),
    toTrack: opt(Bar, 'New track'),
    bars: opt(Bar, 'New length in bars'),
  }),
  run: (song, input) => moveClip(song, input),
});

const deletePatternTool = songTool({
  name: 'delete_pattern',
  description: 'Delete a pattern and every clip of it in the arrangement. Only when the user asks for it.',
  input: Schema.Struct({ pattern: PatternRef }),
  run: (song, { pattern }) => Effect.map(deletePattern(song, pattern), (p) => `Deleted ${p.id} "${p.name}".`),
});

// ---------------------------------------------------------------- prompt

const GUIDE = `You are the composing assistant in ark-tui, a terminal music composer. The user builds songs by talking to you; you make the changes with your tools.

How the song works:
- Tracks are numbered from 1. Each plays on a MIDI channel of an output. On a General MIDI synth (FluidSynth, the usual default output) a track's sound is its program: use find_sound to turn a description like "synth pad" into one. A track without a program sends no program change and plays whatever sound the device has.
- A pattern is a short phrase of notes. Time inside a pattern is in beats (quarter notes) from 0. A pattern can be assigned to the track it is written for.
- The arrangement places patterns on tracks at bars. Bars count from 1. A clip longer than its pattern loops it.
- Middle C is C4 (MIDI 60).

How to work:
- Each user message ends with a <song> block: the song as it was when the user sent it. Your tool results since then say what changed; call get_song if you need the whole song again.
- "That pattern", "it" and the like refer to what you or the user made or mentioned most recently.
- For chords, use the chords input and let voice leading keep them smooth. Write melodies and bass lines as notes.
- For a strummed guitar ("strum C G Am F"), use the guitar input: it picks real guitar shapes and plays each strum like a hand would. Choose the pattern and strength for the style; a capo when the user asks for one, or for bright open shapes in a hard key.
- Drums go on a drum track (set_track with drums: true). Write drum patterns with the drums grid, one row per drum, in 16ths.
- Unless asked, new patterns are not placed in the arrangement.
- When the user says a track plays on a device or synth ("track 1 is the 303 on the Arkeology synth"), set both the track's port (part of the output's name, from list_midi_ports) and its channel. The channel alone still plays to the default output. Also set sendProgram false: such a device has its own sounds, and a program change would make it switch patches (the Arkeology synth loads one), replacing the sound the user set up. Only send a program to choose one of the device's patches on purpose.
- Each track plays to a MIDI output: its own (set_track port) or the song's default (set_song port). When the user names a device ("send the bass to the MicroFreak"), call list_midi_ports and use part of that output's name. A hardware synth plays its own sound, so its program may not matter; keep the channel the device listens on.
- Automation ("raise the resonance on track 2 over 4 bars from bar 2", "open the filter in the last 8 bars") is set_automation: a MIDI CC ramping on the track's channel. With a synth that has its own MCP tools:
  1. Make sure the track plays to that synth (its port and channel, see above). Find the synth slot listening on the track's channel, and read the parameter with its params tool: range, scale, current value and mapped CC.
  2. If it has no CC, map one with the synth's map_cc tool: the usual CC for it when that is free on the channel (74 cutoff, 71 resonance), otherwise one from 20-31 or 102-119 not already used (check the mappings first). Say which CC you used.
  3. Convert values to CC 0-127 over the parameter's full range: linear (v - min) / (max - min) * 127, log ln(v / min) / ln(max / min) * 127. Start ramps from the parameter's current value unless told otherwise. "Raise by 50%" means by half the parameter's range unless the user says otherwise.
  4. set_automation on the track with that CC, labelled with the parameter's name.
  For a device without such tools, use its documented CCs (e.g. CC 74 is often cutoff, CC 71 resonance).
- Move clips with move_clip, which keeps their automation; place_pattern makes a new clip without any.
- Play only when the user asks to hear something. Edits made while the song plays are heard on the next pass.
- Reply in one or two short sentences: what you made or changed, and anything you had to guess.`;

// ---------------------------------------------------------------- playback

/** Playback and MIDI outputs; the Studio provides it. Answers are for the model. */
export interface Transport {
  readonly play: (range: { fromBar: number; toBar?: number | undefined; loop: boolean }) => Promise<string>;
  /** Loop one pattern on its own. */
  readonly playPattern: (ref: string) => Promise<string>;
  readonly stop: () => Promise<string>;
  /** Look for MIDI outputs now and say which tracks play to each. */
  readonly ports: () => Promise<string>;
}

function playbackTools(transport: Transport) {
  const PlayIn = Schema.Struct({
    fromBar: opt(Bar, 'First bar to play (default 1)'),
    toBar: opt(Bar, 'Last bar to play (default: the end of the song)'),
    loop: opt(Schema.Boolean, 'Repeat the bars until stopped (default false)'),
    pattern: opt(Schema.String, 'Instead of the song, loop this one pattern (id or name) on its own, e.g. to let the user hear what you just wrote'),
  });
  const decodePlay = Schema.decodeUnknownResult(Schema.toCodecJson(PlayIn));
  // Playback is not replayed after a crash: the model hears that it was interrupted instead.
  const play = defineTool({
    name: 'play',
    description: 'Play the song out to the MIDI outputs, from a bar to a bar, optionally looping; or loop one pattern on its own. Only when the user asks to hear something.',
    parameters: parametersOf(PlayIn),
    execute: async (args) => {
      const input = decodePlay(args);
      if (Result.isFailure(input)) throw new Error(`invalid input for play: ${input.failure.message}`);
      const { fromBar = 1, toBar, loop = false, pattern } = input.success;
      const text = pattern ? await transport.playPattern(pattern) : await transport.play({ fromBar, toBar, loop });
      return { content: [{ type: 'text', text }] };
    },
  });
  const stop = defineTool({
    name: 'stop',
    description: 'Stop playback.',
    parameters: parametersOf(Schema.Struct({})),
    execute: async () => ({ content: [{ type: 'text', text: await transport.stop() }] }),
  });
  const listPorts = defineTool({
    name: 'list_midi_ports',
    description:
      'Look for MIDI outputs (synths, drum machines, interfaces) now and list them with the tracks that play to each. Use it before sending a track to a device.',
    parameters: parametersOf(Schema.Struct({})),
    replay: 'safe',
    execute: async () => ({ content: [{ type: 'text', text: await transport.ports() }] }),
  });
  return [play, stop, listPorts];
}

// ---------------------------------------------------------------- the extension

const EDIT_TOOLS = [
  getSong,
  getPattern,
  findSound,
  setSong,
  setTrackTool,
  createPatternTool,
  writeNotesTool,
  editPatternTool,
  placePatternTool,
  moveClipTool,
  removeClipsTool,
  deletePatternTool,
  setAutomationTool,
  clearAutomationTool,
  getAutomationTool,
];

/** The composing extension; with a transport, the agent can also play the song. */
export function makeComposer(transport?: Transport) {
  return defineExtension({
    name: 'ark.composer',
    tools: transport ? [...EDIT_TOOLS, ...playbackTools(transport)] : EDIT_TOOLS,
    sections: [section('guide', () => GUIDE, { tag: false })],
    hooks: [hook(GenerationTask, { beforeRequest: ({ messages }) => ({ messages: dropEarlierReasoning(messages) }) })],
  });
}

/**
 * The song as a user message carries it. It goes in the message rather than a
 * system section because providers without mid-conversation system messages
 * collapse every section into the leading system prompt, where the model would
 * see the song after its own edits, before it made them.
 */
export function songContext(song: SongDraft, handEdited: readonly string[] = []): string {
  const edited = handEdited.length
    ? `\nThe user changed ${handEdited.join(', ')} by hand since your last turn (edited it, or played it in on a keyboard); keep those changes unless asked to redo them.`
    : '';
  return `${SONG_OPEN}\nThe song when this message was sent:\n${describeSong(song)}${edited}\n</song>`;
}

export const SONG_OPEN = '<song>';
