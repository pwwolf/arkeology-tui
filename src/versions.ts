// Versions of a song: the conversations of a session, as a tree. Each holds
// its own song (the song document forks with its conversation), so going
// back is switching versions, and nothing is ever thrown away.
//
//   /undo    a fork from before your last message: the song and the
//            conversation as they were, the undone turn kept in the old version
//   /redo    back to the version an undo left
//   /fork    a copy of where you are, to try something
//
// Pure, apart from the document that remembers the names and where you are.

import { defineDoc, ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';

export type VersionsState = {
  /** The version shown and talked to. */
  current: number;
  /** Names given with /fork, by conversation id. */
  names: Record<string, string>;
  /** For a version made by /undo, the version it undid. */
  undoneFrom: Record<string, number>;
};

/** Before any version was made: the session's first conversation, unnamed. */
export const initialVersions = (current: number = ROOT_CONVERSATION_ID): VersionsState => ({ current, names: {}, undoneFrom: {} });

export const VersionsDoc = defineDoc<VersionsState>({
  kind: 'ark.versions',
  version: 1,
  scope: 'session',
  initial: () => initialVersions(),
});

/** What a version needs from its conversation. */
export interface VersionInfo {
  readonly id: number;
  readonly parent?: { readonly conversationId: number; readonly at: number } | undefined;
  /** The user messages written in this version itself (after its fork point), oldest first. */
  readonly ownMessages: readonly string[];
}

export interface VersionItem {
  readonly id: number;
  /** "v2 darker chorus" */
  readonly label: string;
  /** "3 messages · last: make the chords minor" */
  readonly description: string;
  readonly depth: number;
  readonly current: boolean;
}

export interface Entry {
  readonly id: number;
  readonly kind: string;
}

/**
 * Where to fork to undo the last message: the entry just before it, or
 * "start" when it was the first entry (undo starts afresh), or undefined
 * when there is no message to undo. `entries` are visible entries, oldest first.
 */
export function undoPoint(entries: readonly Entry[]): number | 'start' | undefined {
  const last = entries.findLastIndex((e) => e.kind === 'pi.user');
  if (last < 0) return undefined;
  return last === 0 ? 'start' : entries[last - 1].id;
}

/** "v3", or "v3 darker chorus" once named; numbered by when they were made. */
export function versionLabel(id: number, ids: readonly number[], names: Record<string, string>): string {
  const n = [...ids].sort((a, b) => a - b).indexOf(id) + 1;
  const name = names[String(id)];
  return `v${n || '?'}${name ? ` ${name}` : ''}`;
}

/**
 * The versions as a tree, children under their parents. A version left by
 * repeated /undo with nothing written in it is hidden, unless it is the
 * current one.
 */
export function versionTree(versions: readonly VersionInfo[], state: VersionsState): VersionItem[] {
  const ids = versions.map((v) => v.id);
  // Hidden: what repeated undos leave behind, with nothing written in it.
  const visible = (v: VersionInfo) => v.id === state.current || v.ownMessages.length > 0 || state.undoneFrom[String(v.id)] === undefined;
  const byId = new Map(versions.map((v) => [v.id, v]));
  const children = new Map<number | undefined, VersionInfo[]>();
  for (const v of versions) {
    const parent = v.parent?.conversationId;
    children.set(parent, [...(children.get(parent) ?? []), v]);
  }
  const out: VersionItem[] = [];
  const visit = (v: VersionInfo, depth: number) => {
    const shown = visible(v);
    if (shown) {
      // Through hidden leftovers of repeated undos to the version they started from.
      let undone = state.undoneFrom[String(v.id)];
      let steps = 1;
      while (undone !== undefined && byId.has(undone) && !visible(byId.get(undone)!) && state.undoneFrom[String(undone)] !== undefined) {
        undone = state.undoneFrom[String(undone)];
        steps++;
      }
      const what = [
        undone !== undefined
          ? `undo of ${versionLabel(undone, ids, state.names)}${steps > 1 ? `, ${steps} steps back` : ''}`
          : v.parent
            ? `fork of ${versionLabel(v.parent.conversationId, ids, state.names)}`
            : '',
        v.ownMessages.length ? `${v.ownMessages.length} message${v.ownMessages.length > 1 ? 's' : ''}` : '',
        v.ownMessages.length ? `last: ${oneLine(v.ownMessages.at(-1)!)}` : '',
      ].filter(Boolean);
      out.push({ id: v.id, label: versionLabel(v.id, ids, state.names), description: what.join(' · '), depth, current: v.id === state.current });
    }
    for (const child of children.get(v.id) ?? []) visit(child, shown ? depth + 1 : depth);
  };
  for (const root of children.get(undefined) ?? []) visit(root, 0);
  return out;
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 50 ? `${flat.slice(0, 49)}…` : flat;
}
