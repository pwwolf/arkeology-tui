# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

ark-tui is a terminal music composer: you talk to an embedded agent, it edits a song (tracks, patterns, an arrangement of clips, CC automation), and ark-tui plays it out to MIDI devices. README.md covers the user-facing features and commands.

## Commands

```sh
pnpm start                         # new session (needs OPENROUTER_API_KEY in env or .env)
pnpm start --continue              # the most recently used session; --resume picks one, --new <name> starts a named one
pnpm check                         # typecheck + all tests; keep green
pnpm typecheck
node --test test/automation.test.ts                    # one test file
node --test --test-name-pattern='split' test/automation.test.ts
```

Dependencies are managed with pnpm 11 (pinned in `packageManager` and `mise.toml`). Install scripts run only for the packages listed under `allowBuilds` in `pnpm-workspace.yaml` (the MIDI and audio addons); a new dependency with a native addon must be added there, and a clean install (`rm -rf node_modules && pnpm install`) reruns them. pnpm also holds back releases younger than a day.

TypeScript runs directly on Node 26 through type stripping: no build step, import local files with their `.ts` extension, and no enums, namespaces or parameter properties.

Sessions live in `~/.ark-tui/sessions/*.sqlite` (the user's real work); `~/.ark-tui/mcp.json` and `~/.ark-tui/history` sit next to them. When running the app for testing, set `ARK_DATA_DIR` to a scratch directory, and `ARK_MIDI_PORT` to a name that matches no port so nothing plays on the user's speakers or hardware.

## Stack

- **Pi Durable** (`@earendil-works/pi-durable`) runs the agent: conversations, tool calls and documents committed to SQLite, resumable after a crash. **pi-ai** for models (OpenRouter), **pi-tui** for the terminal UI, **pi-mcp** as the MCP client.
- **Effect 4** for services (`Context.Service` + `Layer`), schemas, typed errors and the CLI (`effect/cli`, `@effect/platform-node`). Effect 4 renamed and moved much of 3.x: check API names against `node_modules/effect/dist/*.d.ts` rather than memory.

## Architecture

**Song state is a durable document, not app state.** `SongDoc` (`src/tools.ts`) is a rewindable, conversation-scoped pi-durable document. Every change goes through `applySongEdit`: copy the song, run a pure edit from `src/song.ts` / `src/automation.ts` (Effects failing with `SongError`, whose message is written for the model), validate against the `Song` schema, write it back. Agent tools are built with `songTool()`, which also stores a memo of the answer under the call's task in the same commit, so a tool replayed after a crash answers the same way without editing twice. Edits made from the UI (`/port`) use the same path.

**Tool inputs are Effect Schemas.** `songTool()` turns each into JSON Schema for the model (`parametersOf`) and decodes arguments with `Schema.toCodecJson` (models send `null` for omitted fields). Providers require an object schema; Effect renders an empty `Struct` as "not null", which `parametersOf` rewrites. `test/tools.test.ts` guards this.

**The agent sees the song in each user message, not in the system prompt.** `Studio.submit` attaches `songContext(song)` as a second text block. Providers without native mid-conversation system messages (OpenRouter) collapse every prompt section into the leading system prompt, so a changing song section would show the song *after* the model's own edits. Keep prompt sections static (`GUIDE`, MCP server instructions). The TUI hides that block when showing user messages (`SONG_OPEN`).

**Hand edits** (the pattern editor, recording) go through `Studio.setPatternNotes` → `applySongEdit` like the agent's. Studio remembers which patterns changed by hand, and the next `songContext` tells the agent, so it keeps them rather than rewriting them. The editor's operations are pure (`src/editor.ts`); `src/tui.ts` holds the views (song panel laid out by `src/arrangement.ts`, pattern browser, `PatternEditor`).

**Program changes are optional per track.** No `program` means the device keeps its own sound and nothing is sent (`soundName` says "own sound"); `set_track` takes `sendProgram`. Synths with their own patches, like the Arkeology Synth, load a patch on a program change, so tracks playing them must have none: sending one by default once scrambled the user's synth.

**Guitar** (`src/guitar.ts`): `create_pattern` and `write_notes` take a `guitar` input; a chord-shape solver and strum patterns turn chords into notes string by string, with small timing and velocity variations from a seeded random, so the same input always gives the same notes.

**Services and wiring** (`src/main.ts`): `Studio` depends on `AppConfig`, `Sessions` (session file + lock), `Player`, `McpServers` and `Models` (a service so tests can inject pi-ai's faux provider). `Studio` (`src/studio.ts`) owns the Harness and exposes one plain `StudioView` (conversation view, song, transport, notices, current version) as a `SubscriptionRef`, plus commands. The TUI (`src/tui.ts`) only renders that view and calls those commands. Harness and Chord callbacks run outside fibers; they hand work to Effect with `Effect.runForkWith(context)`.

**Sessions** (`src/sessions.ts`, `src/catalog.ts`): one SQLite file each, locked by the process that opens it. `--session` only opens existing sessions (by file name or by the name stored in `TitleDoc`); a session created and never used is deleted on quit (Studio's finalizers, ordered around the Harness close). The catalog reads other sessions while holding their lock and skips ones another ark-tui has open.

**Versions** (`src/versions.ts`): undo, redo and fork are conversations of the session. `/undo` forks from the entry before the last user message (or starts a new conversation when that was the first entry); `SongDoc` has `fork: "asOf"`, so the fork starts with the song as it was there. A session-scoped `VersionsDoc` remembers the current version, names and undo links. Studio works on a switchable `current` conversation, never the root directly.

**Playback**: `src/render.ts` turns the song (or one pattern) into timed MIDI events per output; `src/player-worker.ts` is the clock, on its own thread (ported from ark-web), timing against `performance.now()` and scheduling note-offs itself. Nothing on that thread may block; it rescans MIDI ports only while stopped. Every render first sends each track's program change (when it has one) and each automated CC's value at the start point, so playback from anywhere (and looping) is repeatable. Song edits during playback re-render and `load` without restarting.

**Recording** (`src/midi-in-worker.ts`, `src/recorder.ts`): a third thread with a normal event loop listens to MIDI inputs (the clock thread's loop never yields, so it can't receive input callbacks). It stamps each message with epoch ms (`performance.timeOrigin + performance.now()`; per-thread `now()` origins differ) and hands it to the clock thread over a `MessageChannel`, waking it via the shared `Atomics` buffer. The clock thread knows the loop position, so it converts messages to beats since the count-in ended and posts numbered take events; Studio assembles notes with the pure `Take` and saves once per pass and at the take's end (per-note saves would re-render the loop under the player). ark-tui only listens; it never forwards input, because the keyboard plays the synth directly. The input thread skips inputs that match ark-tui's own outputs (an IAC bus is both) and must close its ports before being terminated. Restarting the clock ends a take, so while one runs the agent's `play`/`stop` tools are refused (`busyRecording` in Studio) and playing the recorded pattern leaves it going. Recording or looping a pattern whose output isn't connected warns (`unheard`): silent playback looked like a recording bug.

**The click** (`src/schedule.ts`, `src/clicksound.ts`, `src/speaker-worker.ts`): click events are render events marked `click: true`, so the count-in (`soundsDuringCountIn`: clicks only before the capture starts) and re-renders treat them like the rest. Their `out` is a MIDI output, or `SPEAKERS` for the computer's speakers (the default). Speaker clicks never go out as MIDI: the clock thread sends each one about 150 ms ahead to the speaker thread with the epoch ms it should be heard (`clicksDue`, from the same anchor as the MIDI), and starts playback that much later so the first one is ahead too. The speaker thread (audify/RtAudio, loaded only there) places each click at its sample, timing the stream from the device's own buffer reports, so jitter in when JS runs doesn't move it. It starts on first use (`Player.speakers` waits for it); when it can't, Studio falls back to a MIDI click. Like the input thread, it must close its stream before being terminated. Modules the threads import (`countin.ts`, `schedule.ts`, `clicksound.ts`) import nothing at run time: a thread torn down while still loading the native MIDI library crashes the process.

**Outputs**: each track plays to its own `port` or the song's default (`song.port`, else `ARK_MIDI_PORT`), matched by part of the port name. `outputsOf` decides which outputs the player keeps open.

**Automation** (`src/automation.ts`) lives on clips (placements of a pattern), timed from the clip's start: not on patterns (reused elsewhere) and not on the song timeline (moving a clip with `moveClip` takes it along). A ramp over several clips is split between them. Values are CC 0-127; the agent's guide in `src/tools.ts` explains mapping synth parameters to CCs through a synth's MCP tools.

**Other apps' MCP servers** (`src/mcp.ts`): servers in `<dataDir>/mcp.json` (Claude Code's format) become an extension `ark.mcp` with tools named `<server>__<tool>`; it is reinstalled in the registry whenever a server connects (`registry.install` with the same name replaces it, also while conversations run). Only tools marked read-only replay after a crash. `src/reasoning.ts` is a `beforeRequest` hook dropping earlier turns' encrypted reasoning, which breaks routers like `typesafe/jev-router` when OpenRouter switches providers mid-session.

## Tests

`node:test`, no framework. Agent behaviour is tested through a real Harness with pi-ai's faux provider (`test/agent.test.ts`; a response can be a function that receives the request, to assert what the model was sent). `test/studio.test.ts` runs the whole Studio with injected `Models` and a temp `ARK_DATA_DIR`. `test/fixtures/fake-mcp.ts` is a minimal stdio MCP server. Prefer pure functions (layout, rendering, versions, automation) with direct tests, as the existing modules do.

Studio tests that need player events (recording) use `fakePlayer` in `test/studio.test.ts`, which also stands in for the speakers; the real `Player.layer` opens no speakers unless a click plays. When running the app by hand, the click also plays through the real speakers while recording (or with `/click always`): use `/click midi` or `/click off` there. The TUI can be driven in a pty with a terminal emulator (Python's `pyte` works) to check what it draws.

If a test dies with `libc++abi ... Napi::Error`, the MIDI addon crashed while the process exited after some other failure; run the steps as a plain script to see the real error.

## Gotchas

- pi-durable document types must be `type` aliases, not interfaces (they must satisfy `JsonObject`); session-scoped documents take no `history` option.
- `ROOT_CONVERSATION_ID` is 1.
- `effect/cli` boolean flags are required unless given `Flag.withDefault(false)`.
- `TuiAltScreen` registers its own input listener first and swallows all mouse sequences; raw input (e.g. horizontal wheel) has to be caught in a `ProcessTerminal` subclass (`SongTerminal`).
- Type stripping can't read a dependency's `const enum` (audify's `RtAudioFormat`): use the value. audify is CommonJS, so a dynamic `import('audify')` has its exports under `.default`.
- Threads that load a native addon (MIDI input, speakers) must close their ports or stream before `terminate()`, or the addon's callback into the dying thread crashes the process; each has a `close` message answered with `closed`.
- OpenRouter's router models are priced at -1 per token in pi-ai's catalog; `totalCost` leaves them out and shows `+?`.
