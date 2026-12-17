# ark-tui

Compose music by talking to an agent, in the terminal.

```
› Assign track 1 to a synth pad
› Create a 4-beat pattern for pads that's the chords C, G, Am, F
› Assign that pattern to track 1
› Add that to the song at measure 5
```

The song is shown at the top: one row per track, with patterns placed where
they play. As the song grows, bars get narrower, down to two bars per character; a
longer song scrolls. Over the song panel, the mouse wheel scrolls tracks (the
panel takes at most 40% of the screen) and shift+wheel or a sideways scroll
moves through the bars. `/view 17-32` zooms in. While playing, the view pages
along with the playhead. The agent edits it with tools, and you can edit
patterns by hand or play them in from a keyboard.

## Run it

Needs Node 26 and pnpm 11 (`mise install` sets up both) and an [OpenRouter](https://openrouter.ai) key.

```sh
pnpm install
echo 'OPENROUTER_API_KEY=sk-or-...' > .env
pnpm start                        # a new session
pnpm start --new "Acid Jam"       # a new session with a name
pnpm start --resume               # pick a session from a list
pnpm start --continue             # the most recently used session, as you left it
pnpm start --session "Acid Jam"   # an existing session, by its name or file name
pnpm check                        # typecheck + tests
```

While anything plays, a metronome runs along the top: the tempo, a pendulum
that reaches each end of its swing on the beat, and a light for each beat of
the bar.

`--resume` lists every session with its song, length, tracks, messages, when
you last used it and your last message; type to narrow, enter opens. `/name`
names (or renames) the session you're in. `--session` only opens sessions
that exist: a name that matches none fails and lists the sessions there are.
A new session you quit without using is not kept.

Keys: <kbd>enter</kbd> sends (while the agent works, it steers the current
turn), <kbd>esc</kbd> stops the agent, <kbd>↑</kbd> recalls earlier prompts
(the last 100, kept across restarts and shared by every session), `/model
sonnet` picks a model, <kbd>ctrl+c</kbd> quits. Your work is saved as you go;
`--continue` brings it back.

## Strummed guitar

Ask for a strum and the agent writes a guitar part the way a player would:
"strum C G Am F, a bar each, folk style on track 3". It picks real chord shapes
(C is `x32010`, F `133211`, barres for the rest, near the previous chord, or
above a capo), plays each strum as a sweep across the strings (downstrokes low
to high, upstrokes catching the top strings), accents the beat, keeps strings
ringing until they're struck again or the chord changes, and varies timing and
velocity a little, the same way every time.

Patterns are named (`folk` D.DU.UDU, `folk-ghost`, `driving`, `ballad`, `pop`,
`reggae`, `waltz`, `sixteenths`) or written out: `D` down, `U` up, `d`/`u` short
choked strokes, `x` a muted ghost strum, `.` a rest. Strength (soft, medium,
hard) sets how fast and loud the strums are.

It works with any guitar sound: a General MIDI guitar on FluidSynth (program 25
steel, 24 nylon), or the Arkeology Synth's plucked String model, where velocity
also sets brightness.

## Automation

Ask for parameter changes over time: "in measure 2, raise the resonance on
track 2 by 50% over the next 4 bars", "open the filter over the last 8 bars".
They are MIDI CC ramps on the track's channel.

Automation belongs to the **clips** it plays over, the placements of a pattern
in the arrangement, not to the pattern (another place the pattern plays doesn't
get it) and not to the timeline (moving a clip with `move_clip` takes its
automation along). A ramp over several clips is split between them. In the song
panel, `p2~` marks a clip with automation.

With a synth that has its own MCP tools (like the Arkeology Synth), the agent
reads the parameter's range and current value, maps it to a CC if it has none
(the usual one when free, such as 71 for resonance, otherwise one from 20-31
or 102-119), and ramps from where the sound is now. That mapping is saved in
the synth, so `/undo` in ark-tui doesn't remove it.

Playback is repeatable: when it starts (or loops), every automated CC is first
set to its value at that point, so playing from bar 1 again starts from the
same sound.

## Patterns

`/patterns` lists every pattern with its length and where it plays. Pick one
to see its notes: drums as the grid they were written in, everything else as a
piano roll that zooms out to fit (16ths, then 8ths, beats...). In that view,
<kbd>enter</kbd> loops the pattern on its own, <kbd>↑</kbd>/<kbd>↓</kbd> step
through the patterns, and <kbd>esc</kbd> closes it. It follows edits as they
happen, so you can watch the agent rewrite a pattern while it loops.

## Editing patterns by hand

`/edit p3` (or `e` in a pattern's view, or `/edit` to pick one) opens the
pattern on a grid. <kbd>space</kbd> plays it, looping, from the beginning, and
`p` from the cursor; while it plays, each change is heard on the next pass.

| Key | |
| --- | --- |
| arrows | move the cursor (<kbd>PgUp</kbd>/<kbd>PgDn</kbd> an octave, <kbd>Home</kbd>/<kbd>End</kbd> the ends) |
| <kbd>enter</kbd> · click | add a note at the cursor, or remove the one there |
| <kbd>backspace</kbd> | remove the note at the cursor |
| <kbd>shift</kbd>+arrows | move the note: a step, a semitone, or to the next drum |
| `[` `]` | shorter or longer by a step (with no note there: the length of new notes) |
| `-` `+` | softer or louder (with no note there: the velocity of new notes) |
| `,` `.` | a coarser or finer grid: beats, 8ths, 16ths, 32nds |
| <kbd>space</kbd> | play from the beginning (looping), or stop |
| `p` | play from the cursor (again from there while playing) |
| `r` | record into this pattern from a MIDI keyboard |
| `u` `U` | undo, redo |
| <kbd>esc</kbd> | close (stopping playback it started) |

The grid shows notes, it doesn't quantize them: a humanized strum keeps its
timing unless you move a note. Drum patterns show the common drums as rows, so
you can add one the pattern doesn't use yet. Your edits are saved with the song
as you make them, and your next message tells the agent which patterns you
edited by hand, so it keeps them.

## Recording from a MIDI keyboard

Plug in a keyboard: ark-tui listens to every MIDI input within a couple of
seconds (`/inputs` lists them). It only listens. The keyboard plays your synth
directly, as it did before, so nothing sounds twice; the keyboard's MIDI
channel decides which synth slot you hear. The Arkeology Synth connects to
keyboards when it starts (or from its `p` screen), so a keyboard plugged in
later is recorded but not heard until you connect it there.

The take plays back on the pattern's track, so set the keyboard to that
track's channel to hear while you play what you'll get; ark-tui warns once
when they differ.

`/record p3` loops the pattern on its track's sound, counts in a bar (watch
the metronome), then records what you play. `/record new` records into a new,
empty pattern instead: `/record new 2 bars track 3 "riff"` sets its length,
track and name (by default a bar on the first track, called "take 1", "take
2"...); `/record` alone lists the patterns with "+ New pattern" first. Each pass adds to what's there,
and `/stop` ends it, keeping notes still held. `/record p3 q16` snaps starts to
16ths (`q8`, `q4` too); without it, timing is kept as played. In the pattern
editor, `r` records into the pattern you're editing, and the notes appear on
the grid after each pass; `u` afterwards undoes the whole take.

While you record, a click plays through your computer's speakers on every
beat, higher and louder on each bar's first, from the count-in on. The count-in
is the click alone: the pattern comes in on the downbeat. The click is timed
from the same clock as the MIDI, so it keeps time with your synth; if it sounds
a little ahead or behind, `/click offset -10` moves it (milliseconds, negative
is earlier). It isn't recorded: ark-tui records only what comes in from the
keyboard.

`/click` shows the setting; `/click off`, `/click always` (during ordinary
playback too) and `/click record` change when it sounds. `/click midi` sends
it to your synth instead, as a rim (General MIDI drum note 37) on channel 10 of
the track's output, so a drum sound there plays it; `/click 10 arkeology` picks
the channel and output, `/click speakers` goes back. It's saved with the song.
The speakers open the first time a click plays (if they can't, the click goes
over MIDI and ark-tui says so) and stay on the output that was the default
then: headphones plugged in later don't get it until you restart.

A take runs until you stop it: playing the pattern you're recording (enter in
its view, `p` in the editor) leaves it going, and the agent can't start
playback while you record. Starting other playback, or `/stop`, ends it, and
ark-tui says how many notes it kept.

It handles what keyboards send: velocity-0 note-offs, the sustain pedal
(released notes last until the pedal lifts), notes held across the loop's end,
and downbeats hit a little early. Program changes from the keyboard are
ignored. Your next message tells the agent the pattern was played in, so you
can ask it to tidy the timing, harmonize what you played, or build around it.

## Playing

| Command | |
| --- | --- |
| `/play` | play the song from bar 1 |
| `/play 5` · `/play 5-8` | from bar 5 · bars 5 to 8 |
| `/play p3` | loop pattern p3 on its own, on its track's sound |
| `/edit p3` | edit a pattern by hand on a grid |
| `/record p3` · `/record p3 q16` | record from a MIDI keyboard into p3 · snapped to 16ths |
| `/record new 2 bars track 3` | record into a new, empty pattern on track 3 |
| `/inputs` | the MIDI keyboards listened to |
| `/click` · `/click off` · `/click always` · `/click offset -10` · `/click midi` · `/click 10 arkeology` | the metronome click: show · off · during all playback · move it (ms) · over MIDI instead of the speakers · its MIDI channel and output |
| `/patterns` · `/patterns bass` | every pattern (type to narrow): where it plays; pick one to see its notes |
| `/loop` · `/loop 5-8` | the same, repeating until `/stop` |
| `/stop` | stop |
| `/name Acid Jam` | name this session (shown in `--resume`, taken by `--session`) |
| `/mcp` | reconnect the apps in `mcp.json` and say which are connected |
| `/view 17-32` · `/view` | zoom the song panel into bars 17-32 · show the whole song again |
| `/ports` | look for MIDI outputs, list what plays to each, pick the default |
| `/port microfreak` | send every track without its own output to the first output whose name contains "microfreak" |
| `/port 2 microfreak` · `/port 2 default` | send track 2 there · back to the default |

Type `/` to see the commands; <kbd>tab</kbd> or <kbd>enter</kbd> completes
them, and `/port` and `/model` complete their arguments too.

You can also ask: "play it from bar 5", "loop bars 1-4", "stop", "what MIDI
devices are there?", "send the bass to the MicroFreak". Edits made while it
plays are heard on the next pass.

Each track sends its notes on its own channel, to its own MIDI output or the
song's default one. A track sends a program change only when a sound was chosen
for it (a General MIDI sound on FluidSynth, say); a track on a synth with its own
sounds sends none, so playing never switches the synth's patches. Outputs are matched by part of their
name, saved with the song, and reconnected when a device is plugged back in;
while stopped, ark-tui looks for new devices every two seconds. A new song's
default output is the first whose name contains `FluidSynth` (`ARK_MIDI_PORT`
changes that). To hear it without hardware:

```sh
brew install fluid-synth
fluidsynth -a coreaudio -m coremidi /opt/homebrew/share/fluid-synth/sf2/VintageDreamsWaves-v2.sf2
```

The clock runs on its own thread (ported from ark-web), timed against an
absolute clock, so the agent streaming or the UI redrawing can't make a note
late.

## Undo and versions

| Command | |
| --- | --- |
| `/undo` | go back to before your last message: the song and the conversation |
| `/redo` | bring back what `/undo` took away |
| `/fork darker` | a copy of where you are, to try something; the original stays as it was |
| `/versions` | every version as a tree; pick one to switch to it |

Nothing is thrown away. `/undo` doesn't delete the turn; it makes a new
version from before it (a fork of the conversation, with the song as it was
then), and the old version stays in `/versions`. The agent in a version only
sees that version's conversation. `--continue` reopens the version you were on.

Undo covers ark-tui's song. Changes made in other apps through their MCP tools
(a synth's sounds) stay as they are.

## Other apps' MCP servers

The agent can use the tools of other apps that run an MCP server, such as a
synth that sets up its own sounds. Then one prompt can do both: "put a 303
bass on the Arkeology synth and write a bassline for it on track 2" sets up the
synth through its MCP tools and sends it the notes over MIDI.

List them in `~/.ark-tui/mcp.json`, in Claude Code's format:

```json
{
  "mcpServers": {
    "arkeology": { "type": "http", "url": "http://127.0.0.1:7878/mcp" },
    "other": { "type": "stdio", "command": "some-mcp-server", "args": [] }
  }
}
```

Their tools reach the agent as `<server>__<tool>` (`arkeology__set_params`),
with each server's own instructions. An app that isn't running yet connects
when it is: before your next message, or now with `/mcp`. A call that finds
the app restarted reconnects once. After a crash, only tools the app marks
read-only run again; the agent is told the others were interrupted.

## Sessions are durable

A session is one SQLite file, `~/.ark-tui/sessions/<name>.sqlite`, holding the
conversation and the song together. It is built on
[Pi Durable](https://earendil.com/posts/pi-durable/): every model response, tool
call and song edit is committed before the next step. Quit or crash at any
point (even `kill -9` in the middle of a turn) and `--continue` picks up where
it stopped. An edit that committed is never applied twice.

The song is a *rewindable* document of the conversation, so a fork of the
conversation (what `/undo` and `/fork` make) starts with the song as it was at
the fork point.

## Code

TypeScript run directly by Node (type stripping), written with
[Effect 4](https://effect.website/).

| File | Holds |
| --- | --- |
| `src/song.ts` | the song schema (Effect Schema) and every edit, pure, failing with `SongError` |
| `src/gm.ts` | General MIDI sound names and search |
| `src/tools.ts` | the agent's tools and prompt as a pi-durable extension; the song document |
| `src/studio.ts` | `Studio` service: the Harness, the session's conversation and song as one view |
| `src/sessions.ts` | `Sessions` service: session files and their lock |
| `src/catalog.ts` | every session's name and summary, and finding a session by name |
| `src/resume.ts` | the `--resume` picker |
| `src/config.ts` | `AppConfig`: `ARK_DATA_DIR`, `ARK_MODEL`, `.env` loading |
| `src/render.ts` | song → timed MIDI messages for a range of bars, each for its track's output |
| `src/arrangement.ts` | the song panel's layout: which bars each column shows, and the clips in them |
| `src/editor.ts` | the pattern editor's grid and edits |
| `src/patternview.ts` | a pattern for people: where it's used, its notes as a grid or piano roll |
| `src/guitar.ts` | guitar chord shapes and strumming |
| `src/automation.ts` | automation: CC ramps on clips, split across clips, moving with them |
| `src/metronome.ts` | the metronome shown while playing |
| `src/ports.ts` | which MIDI outputs exist and which tracks play to each |
| `src/mcp.ts` | `McpServers` service: other apps' MCP tools for the agent |
| `src/versions.ts` | versions: undo, redo and forks as conversations, and their tree |
| `src/models.ts` | the models the agent can use, as a service |
| `src/reasoning.ts` | drops earlier turns' encrypted reasoning before each request |
| `src/player.ts`, `src/player-worker.ts` | `Player` service and the MIDI clock thread |
| `src/midi-in-worker.ts` | the MIDI input thread: listens to keyboards for recording |
| `src/recorder.ts` | a take: what was played, turned into notes |
| `src/countin.ts`, `src/schedule.ts` | what sounds during a count-in; which clicks fall due, for the speakers |
| `src/clicksound.ts`, `src/speaker-worker.ts` | the click's sound, and the thread that plays it through the speakers |
| `src/history.ts` | the prompt history, kept across restarts |
| `src/tui.ts` | the terminal UI (pi-tui) |
| `src/main.ts` | command line (`effect/cli`) |

Each tool's input is an Effect Schema. Its JSON Schema is what the model sees,
and decoding with the schema is the final check before an edit runs. An edit
runs on a copy of the song, is validated against the song schema, and is
committed together with a memo of its answer, so a replay after a crash answers
the same way without editing twice.

The song overview reaches the model inside each user message rather than as a
system prompt section. Providers that don't support system messages mid-conversation
(OpenRouter, for one) collapse every section into the leading system prompt,
where the model would see the song *after* its own edits and conclude they had
changed nothing.

| Variable | Default | |
| --- | --- | --- |
| `OPENROUTER_API_KEY` | | read from the environment or `.env` |
| `ARK_MODEL` | `anthropic/claude-sonnet-5.5` | the model new sessions start with (OpenRouter id) |
| `ARK_DATA_DIR` | `~/.ark-tui` | where sessions live |
| `ARK_MIDI_PORT` | `FluidSynth` | a new song's default output: the first whose name contains this |

## Not done yet

- No note effects (humanize, swing, echo).
- No MIDI clock out to sync devices.
- No switching sessions without restarting.
