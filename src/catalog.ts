// Every session with what it holds, for --resume and for opening a session
// by its name. A session's name lives inside it (TitleDoc): its file keeps the
// name it was made with, since an open SQLite file can't safely be renamed.
//
// Reading a session holds its lock, so it can't happen while another ark-tui
// writes to it; a session open elsewhere is listed without its contents.

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { type ConversationId, createRegistry, defineDoc, type EntryRecord, Harness, ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { Effect } from 'effect';
import { SessionError, Sessions, slug } from './sessions.ts';
import { songBars } from './song.ts';
import { SONG_OPEN, SongDoc } from './tools.ts';
import { VersionsDoc } from './versions.ts';

const context = BACKGROUND_CONTEXT;

/** What the user calls the session. */
export const TitleDoc = defineDoc<{ title: string }>({
  kind: 'ark.title',
  version: 1,
  scope: 'session',
  initial: () => ({ title: '' }),
});

export interface SessionSummary {
  /** Its file name, which --session also takes. */
  readonly name: string;
  readonly title?: string;
  readonly modified: Date;
  /** Open in another ark-tui: its contents weren't read. */
  readonly busy?: boolean;
  readonly song?: { readonly name: string; readonly bars: number; readonly tracks: number };
  readonly messages?: number;
  readonly lastMessage?: string;
}

/** The text a user typed, without the song the message carries for the model. */
export function userText(entry: EntryRecord | undefined): string {
  const m = entry?.model?.[0];
  if (m?.role !== 'user') return '';
  if (typeof m.content === 'string') return m.content;
  return m.content.flatMap((b) => (b.type === 'text' && !b.text.startsWith(SONG_OPEN) ? [b.text] : [])).join(' ');
}

/** Open a session's file just to read it: no models, no tools, nothing resumed. */
async function read(file: string): Promise<Omit<SessionSummary, 'name' | 'modified'>> {
  const harness = await Harness.open(await openNodeSqliteStorage(file), { models: createModels(), registry: createRegistry() }, context);
  try {
    const title = (await harness.snapshot(TitleDoc, context))?.title || undefined;
    const versions = await harness.snapshot(VersionsDoc, context);
    const conversation =
      (await harness.conversation((versions?.current ?? ROOT_CONVERSATION_ID) as ConversationId, context)) ?? (await harness.root(context, {}));
    const song = await harness.snapshot(SongDoc, conversation.id, context);
    const page = await conversation.entries({}, 1000, undefined, context);
    const users = page.items.filter((e) => e.kind === 'pi.user');
    return {
      ...(title ? { title } : {}),
      ...(song ? { song: { name: song.name, bars: songBars(song), tracks: song.tracks.length } } : {}),
      messages: users.length,
      ...(users[0] ? { lastMessage: userText(users[0]).replace(/\s+/g, ' ').trim() } : {}),
    };
  } finally {
    await harness.close(context);
  }
}

/** Every session, newest first, with what it holds. */
export const summaries = Effect.gen(function* () {
  const sessions = yield* Sessions;
  const all = yield* sessions.list;
  return yield* Effect.forEach(all, ({ name, modified }) =>
    Effect.gen(function* () {
      if ((yield* sessions.heldBy(name)) !== undefined) return { name, modified, busy: true } satisfies SessionSummary;
      const contents = yield* Effect.scoped(
        Effect.flatMap(sessions.hold(name), (s) => Effect.tryPromise({ try: () => read(s.file), catch: (e) => new SessionError({ message: String(e) }) })),
      ).pipe(Effect.orElseSucceed(() => ({ busy: true })));
      return { name, modified, ...contents } satisfies SessionSummary;
    }),
  );
});

/**
 * The session a name means: its file name (with or without .sqlite, or a
 * path), or the name it was given. Fails with the sessions there are.
 */
export const resolve = (input: string) =>
  Effect.gen(function* () {
    const sessions = yield* Sessions;
    const all = yield* sessions.list;
    const byFile = slug(input.trim().split(/[\\/]/).pop()!.replace(/\.sqlite$/i, ''));
    if (all.some((s) => s.name === byFile)) return byFile;
    const titled = (yield* summaries).filter((s) => s.title && slug(s.title) === slug(input));
    if (titled.length === 1) return titled[0].name;
    const list = (yield* summaries).map((s) => (s.title ? `"${s.title}" (${s.name})` : s.name)).join(', ');
    return yield* new SessionError({
      message:
        titled.length > 1
          ? `more than one session is called "${input}": ${titled.map((s) => s.name).join(', ')}; use one of those`
          : `there is no session "${input}". Sessions: ${list || 'none yet'}. --resume picks one; --new "${input}" starts one by that name.`,
    });
  });

/** One line about a session for the picker: "97 bars · 4 tracks · 42 messages · Oct 2 16:50 · last: …" */
export function describeSession(s: SessionSummary): string {
  const when = s.modified.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  if (s.busy) return `open in another ark-tui · ${when}`;
  const parts = [
    s.song && s.song.tracks ? `${s.song.bars} bars · ${s.song.tracks} track${s.song.tracks === 1 ? '' : 's'}` : 'no song yet',
    `${s.messages ?? 0} message${s.messages === 1 ? '' : 's'}`,
    when,
  ];
  if (s.lastMessage) parts.push(`last: ${s.lastMessage.length > 60 ? `${s.lastMessage.slice(0, 59)}…` : s.lastMessage}`);
  return parts.join(' · ');
}
