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

/**
 * Which session to open: a new one (its file named after `name` when given),
 * the most recently used, or an existing one by file name.
 */
export type Which =
  | { readonly kind: 'new'; readonly name?: string | undefined }
  | { readonly kind: 'latest' }
  | { readonly kind: 'named'; readonly name: string };

export class SessionError extends Data.TaggedError('SessionError')<{ readonly message: string }> {}

export class Sessions extends Context.Service<
  Sessions,
  {
    readonly list: Effect.Effect<readonly { name: string; modified: Date }[], SessionError>;
    /** Open a session for the life of the scope, holding its lock. A named session must exist. */
    readonly open: (which: Which) => Effect.Effect<SessionFile, SessionError, Scope.Scope>;
    /** Hold a session's lock for the life of the scope, to read it without another ark-tui writing. */
    readonly hold: (name: string) => Effect.Effect<SessionFile, SessionError, Scope.Scope>;
    /** The pid of another ark-tui that has this session open, if any. */
    readonly heldBy: (name: string) => Effect.Effect<number | undefined>;
    /** Delete a session's files: for one created and never used. */
    readonly discard: (file: string) => Effect.Effect<void>;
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

      const fileOf = (name: string) => path.join(dir, `${name}.sqlite`);
      const exists = (file: string) => fs.exists(file).pipe(Effect.mapError(failed('cannot read the session')));

      /** Another live ark-tui's pid, from the lock next to the session. A lock left by a crash doesn't count. */
      const heldBy = (name: string) =>
        fs.readFileString(`${fileOf(name)}.lock`).pipe(
          Effect.option,
          Effect.map((text) => {
            const pid = Option.isSome(text) ? Number(text.value.trim()) : NaN;
            return Number.isInteger(pid) && pid !== process.pid && alive(pid) ? pid : undefined;
          }),
        );

      const lock = (name: string) =>
        Effect.acquireRelease(
          Effect.gen(function* () {
            const pid = yield* heldBy(name);
            if (pid !== undefined) return yield* new SessionError({ message: `session "${name}" is open in another ark-tui (pid ${pid})` });
            const lockFile = `${fileOf(name)}.lock`;
            yield* fs.writeFileString(lockFile, String(process.pid)).pipe(Effect.mapError(failed('cannot lock the session')));
            return lockFile;
          }),
          (lockFile) => fs.remove(lockFile).pipe(Effect.ignore),
        );

      const available = Effect.map(list, (all) => all.map((s) => s.name).join(', ') || 'none yet');

      const open = (which: Which) =>
        Effect.gen(function* () {
          let name: string;
          if (which.kind === 'latest') {
            const newest = (yield* list)[0];
            if (!newest) return yield* new SessionError({ message: 'there is no session to continue yet; start one without --continue' });
            name = newest.name;
          } else if (which.kind === 'named') {
            name = sessionName(which.name);
            if (!(yield* exists(fileOf(name)))) {
              return yield* new SessionError({ message: `there is no session "${which.name}". Sessions: ${yield* available}. --resume picks one; --new "${which.name}" starts one by that name.` });
            }
          } else if (which.name !== undefined) {
            name = sessionName(which.name);
            if (yield* exists(fileOf(name))) {
              return yield* new SessionError({ message: `there is already a session "${name}"; --session "${name}" opens it` });
            }
          } else {
            name = timestampName(new Date());
          }
          const file = fileOf(name);
          const created = !(yield* exists(file));
          yield* lock(name);
          return { name, file, created };
        });

      const hold = (name: string) =>
        Effect.gen(function* () {
          const file = fileOf(name);
          if (!(yield* exists(file))) return yield* new SessionError({ message: `there is no session "${name}"` });
          yield* lock(name);
          return { name, file, created: false };
        });

      const discard = (file: string) =>
        Effect.forEach([file, `${file}-wal`, `${file}-shm`], (f) => fs.remove(f).pipe(Effect.ignore), { discard: true });

      return { list, open, hold, heldBy, discard };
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

/**
 * The session a name means: "my song", "2026-10-02-121316", its file name
 * "2026-10-02-121316.sqlite" or a path to that file all name the same one.
 */
export function sessionName(input: string): string {
  const base = input.trim().split(/[\\/]/).pop() ?? '';
  return slug(base.replace(/\.sqlite$/i, ''));
}

export function slug(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'untitled';
}

/** "2026-10-02-0915": sorts by time and reads as a date. */
function timestampName(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
