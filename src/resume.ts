// --resume: pick the session to open from a list, before anything else starts.

import { ProcessTerminal, type SelectItem, TuiAltScreen } from '@earendil-works/pi-tui';
import { Effect } from 'effect';
import { describeSession, summaries } from './catalog.ts';
import type { Which } from './sessions.ts';
import { FilterList } from './tui.ts';

const NEW = '\u0000new';

/** The session picked, or undefined when the user leaves with esc. */
export const pickSession = Effect.gen(function* () {
  const sessions = yield* summaries;
  const items: SelectItem[] = [
    { value: NEW, label: '+ New session', description: 'start a new song' },
    ...sessions.map((s) => ({
      value: s.name,
      label: s.title ?? s.name,
      description: `${s.title ? `${s.name} · ` : ''}${describeSession(s)}`,
    })),
  ];
  return yield* Effect.acquireUseRelease(
    Effect.sync(() => new TuiAltScreen(new ProcessTerminal(), false)),
    (ui) =>
      Effect.callback<Which | undefined>((resume) => {
        const done = (which: Which | undefined) => resume(Effect.succeed(which));
        const list = new FilterList(
          `Resume a session (${sessions.length}) · type to narrow · enter opens · esc quits`,
          items,
          '',
          (value) => done(value === NEW ? { kind: 'new' } : { kind: 'named', name: value }),
          () => done(undefined),
        );
        ui.addChild(list);
        ui.setFocus(list);
        ui.start();
      }),
    (ui) => Effect.sync(() => ui.stop()),
  );
});
