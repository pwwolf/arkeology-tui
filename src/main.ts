#!/usr/bin/env node
// ark-tui: compose music by talking to an agent.
//
//   ark-tui                       a new session
//   ark-tui --new "Acid Jam"      a new session with a name
//   ark-tui --resume              pick a session from a list
//   ark-tui --continue            the most recently used session, as you left it
//   ark-tui --session "Acid Jam"  an existing session, by its name or file name

import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Option } from 'effect';
import { Command, Flag } from 'effect/cli';
import { AppConfig } from './config.ts';
import { resolve } from './catalog.ts';
import { pickSession } from './resume.ts';
import { Sessions, type Which } from './sessions.ts';
import { McpServers } from './mcp.ts';
import { Models } from './models.ts';
import { Player } from './player.ts';
import { Studio } from './studio.ts';
import { runTui } from './tui.ts';

const ark = Command.make(
  'ark-tui',
  {
    continue: Flag.Boolean('continue').pipe(Flag.withAlias('c'), Flag.withDescription('Reopen the most recently used session'), Flag.withDefault(false)),
    resume: Flag.Boolean('resume').pipe(Flag.withAlias('r'), Flag.withDescription('Pick the session to open from a list'), Flag.withDefault(false)),
    session: Flag.String('session').pipe(Flag.withAlias('s'), Flag.withDescription('Open an existing session, by its name or file name'), Flag.optional),
    new: Flag.String('new').pipe(Flag.withAlias('n'), Flag.withDescription('Start a new session with this name'), Flag.optional),
  },
  (flags) =>
    Effect.gen(function* () {
      const which: Which | undefined = Option.isSome(flags.new)
        ? { kind: 'new', name: flags.new.value }
        : Option.isSome(flags.session)
          ? { kind: 'named', name: yield* resolve(flags.session.value) }
          : flags.resume
            ? yield* pickSession
            : flags.continue
              ? { kind: 'latest' }
              : { kind: 'new' };
      // Esc in the --resume list: nothing to open.
      if (!which) return;
      const studio = Studio.layer(which).pipe(Layer.provide([Player.layer, McpServers.layer, Models.layer]));
      yield* runTui.pipe(Effect.scoped, Effect.provide(studio));
    }).pipe(
      // A session that can't be opened is the user's to fix: say why in one line.
      Effect.catchTag('SessionError', (e) =>
        Effect.sync(() => {
          console.error(`ark-tui: ${e.message}`);
          process.exitCode = 1;
        }),
      ),
      Effect.provide(Sessions.layer.pipe(Layer.provideMerge(AppConfig.layer), Layer.provideMerge(NodeServices.layer))),
    ),
).pipe(Command.withDescription('Compose music by talking to an agent'));

Command.run(ark, { version: '0.1.0' }).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
