// A session is one SQLite file holding a conversation and the song it made:
//
//   <dataDir>/sessions/<name>.sqlite
//
// Opening one takes a lock file next to it, so a second process cannot write
// to it at the same time. A lock whose process is gone (after a crash) is
// taken over.

import { Context, Data, Effect, FileSystem, Layer, Option, Path, type Scope } from 'effect';
import { AppConfig } from './config.ts';

export interface SessionFile {
  readonly name: string;
  readonly file: string;
  readonly created: boolean;
}

export type Which = { readonly kind: 'new' } | { readonly kind: 'latest' } | { readonly kind: 'named'; readonly name: string };

export class SessionError extends Data.TaggedError('SessionError')<{ readonly message: string }> {}

export class Sessions extends Context.Service<
  Sessions,
  {
    readonly list: Effect.Effect<readonly { name: string; modified: Date }[], SessionError>;
    /** Open a session for the life of the scope, holding its lock. */
    readonly open: (which: Which) => Effect.Effect<SessionFile, SessionError, Scope.Scope>;
  }
>()('ark/Sessions') {
  static readonly layer = Layer.effect(
    Sessions,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { dataDir } = yield* AppConfig;
      const dir = path.join(dataDir, 'sessions');
      const failed = (what: string) => (e: unknown) => new SessionError({ message: `${what}: ${String((e as Error)?.message ?? e)}` });
      yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.mapError(failed(`cannot create ${dir}`)));

      const list = Effect.gen(function* () {
        const files = (yield* fs.readDirectory(dir)).filter((f) => f.endsWith('.sqlite'));
        const sessions = yield* Effect.forEach(files, (f) =>
          Effect.map(fs.stat(path.join(dir, f)), (info) => ({
            name: f.slice(0, -'.sqlite'.length),
            modified: Option.getOrElse(info.mtime, () => new Date(0)),
          })),
        );
        return sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());
      }).pipe(Effect.mapError(failed('cannot list sessions')));

      const lock = (file: string) =>
        Effect.acquireRelease(
          Effect.gen(function* () {
            const lockFile = `${file}.lock`;
            const holder = yield* fs.readFileString(lockFile).pipe(Effect.option);
            const pid = Option.map(holder, (s) => Number(s.trim()));
            if (Option.isSome(pid) && pid.value !== process.pid && alive(pid.value)) {
              return yield* new SessionError({ message: `this session is open in another ark-tui (pid ${pid.value})` });
            }
            yield* fs.writeFileString(lockFile, String(process.pid)).pipe(Effect.mapError(failed('cannot lock the session')));
            return lockFile;
          }),
          (lockFile) => fs.remove(lockFile).pipe(Effect.ignore),
        );

      const open = (which: Which) =>
        Effect.gen(function* () {
          let name: string;
          if (which.kind === 'latest') {
            const newest = (yield* list)[0];
            if (!newest) return yield* new SessionError({ message: 'there is no session to continue yet; start one without --continue' });
            name = newest.name;
          } else if (which.kind === 'named') {
            name = slug(which.name);
          } else {
            name = timestampName(new Date());
          }
          const file = path.join(dir, `${name}.sqlite`);
          const created = !(yield* fs.exists(file).pipe(Effect.mapError(failed('cannot read the session'))));
          yield* lock(file);
          return { name, file, created };
        });

      return { list, open };
    }),
  );
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function slug(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'untitled';
}

/** "2026-10-02-0915": sorts by time and reads as a date. */
function timestampName(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
