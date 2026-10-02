// Which MIDI outputs exist and which tracks play to them, for people and the model.

import type { Song, SongDraft } from './song.ts';

export interface PortState {
  readonly ports: readonly string[];
  /** For each output asked for by part of its name, the port it is connected to, or null. */
  readonly connected: Readonly<Record<string, string | null>>;
}

/** The tracks that play to each wanted output name; tracks without a port play to `defaultPort`. */
function tracksByWant(song: Song | SongDraft, defaultPort: string): Map<string, number[]> {
  const by = new Map<string, number[]>([[defaultPort, []]]);
  for (const t of song.tracks) {
    const want = t.port ?? defaultPort;
    by.set(want, [...(by.get(want) ?? []), t.number]);
  }
  return by;
}

const trackList = (numbers: readonly number[]) => (numbers.length ? `track${numbers.length > 1 ? 's' : ''} ${numbers.join(', ')}` : 'no tracks');

/** For each port that something plays to: "default, tracks 1, 3". */
export function portUsers(song: Song | SongDraft, defaultPort: string, state: PortState): Map<string, string> {
  const users = new Map<string, string>();
  for (const [want, tracks] of tracksByWant(song, defaultPort)) {
    const port = state.connected[want];
    if (!port) continue;
    const what = `${want === defaultPort ? 'default, ' : ''}${trackList(tracks)}`;
    users.set(port, users.has(port) ? `${users.get(port)}; ${what}` : what);
  }
  return users;
}

/**
 * "MIDI outputs:" with each port and what plays to it, then the outputs asked
 * for that are not connected.
 */
export function describePorts(song: Song | SongDraft, defaultPort: string, state: PortState): string {
  const wants = tracksByWant(song, defaultPort);
  const lines = [state.ports.length ? 'MIDI outputs:' : 'There are no MIDI outputs. Start a synth (e.g. fluidsynth) or connect a device.'];
  const users = portUsers(song, defaultPort, state);
  for (const port of state.ports) lines.push(`  ${port}${users.has(port) ? `  ← ${users.get(port)}` : ''}`);
  const missing = [...wants].filter(([want, tracks]) => !state.connected[want] && (tracks.length || want === defaultPort));
  for (const [want, tracks] of missing) {
    lines.push(`Not connected: nothing matches "${want}"${want === defaultPort ? ' (the default output)' : ''}, used by ${trackList(tracks)}.`);
  }
  return lines.join('\n');
}

/** The outputs asked for but not connected, with the tracks that need them. */
export function missingOutputs(song: Song | SongDraft, defaultPort: string, state: PortState): string[] {
  return [...tracksByWant(song, defaultPort)]
    .filter(([want, tracks]) => tracks.length && !state.connected[want])
    .map(([want, tracks]) => `"${want}" (${trackList(tracks)})`);
}
