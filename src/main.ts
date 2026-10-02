#!/usr/bin/env node
// ark-tui: compose music by talking to an agent.
//
//   ark-tui                 a new session
//   ark-tui --continue      the most recent session, as you left it
//   ark-tui --session demo  open (or start) the session called "demo"

import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Option } from 'effect';
import { Command, Flag } from 'effect/cli';
import { AppConfig } from './config.ts';
import { Sessions, type Which } from './sessions.ts';
import { McpServers } from './mcp.ts';
import { Models } from './models.ts';
import { Player } from './player.ts';
import { Studio } from './studio.ts';
import { runTui } from './tui.ts';

const ark = Command.make(
  'ark-tui',
  {
    continue: Flag.Boolean('continue').pipe(Flag.withAlias('c'), Flag.withDescription('Reopen the most recent session'), Flag.withDefault(false)),
    session: Flag.String('session').pipe(Flag.withAlias('s'), Flag.withDescription('Open or start the session with this name'), Flag.optional),
  },
  (flags) => {
    const which: Which = Option.isSome(flags.session)
      ? { kind: 'named', name: flags.session.value }
      : flags.continue
        ? { kind: 'latest' }
        : { kind: 'new' };
    const studio = Studio.layer(which).pipe(Layer.provide([Sessions.layer, Player.layer, McpServers.layer, Models.layer]), Layer.provideMerge(AppConfig.layer));
    return runTui.pipe(Effect.scoped, Effect.provide(studio.pipe(Layer.provide(NodeServices.layer))));
  },
).pipe(Command.withDescription('Compose music by talking to an agent'));

Command.run(ark, { version: '0.1.0' }).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
