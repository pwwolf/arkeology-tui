// MIDI input: listens to the keyboards and controllers on the system and hands
// what they play to the clock thread, which times it for recording. It only
// listens: a keyboard plays the synth directly, and ark-tui never sends these
// messages on, so nothing sounds twice.
//
// This thread has an ordinary event loop (the clock thread's never runs, so it
// can't receive input callbacks itself). Each message is stamped with the
// moment it arrived as epoch milliseconds, the one clock both threads share.

import { parentPort, workerData } from 'node:worker_threads';
import { Input } from '@julusian/midi';
import type { KeyMessage } from './player-worker.ts';

export type ToInput =
  /** Don't listen to inputs whose name contains any of these: ark-tui's own outputs (an IAC bus is both). */
  | { type: 'exclude'; names: readonly string[] }
  | { type: 'close' };

export type FromInput =
  /** The inputs listened to now. */
  | { type: 'inputs'; names: string[] }
  | { type: 'closed' }
  | { type: 'error'; message: string };

const main = parentPort!;
const keys = workerData.keys as MessagePort;
const wake = new Int32Array(workerData.wake as SharedArrayBuffer);

const open = new Map<string, Input>();
let exclude: readonly string[] = [];
let closing = false;
let announced = false;

const excluded = (name: string) => exclude.some((e) => e && name.toLowerCase().includes(e.toLowerCase()));

function receive(data: number[]) {
  const status = data[0] & 0xf0;
  // Channel messages only (notes, the sustain pedal and other controllers, bends); never program changes.
  if (status < 0x80 || status > 0xe0 || status === 0xc0) return;
  keys.postMessage({ data, at: performance.timeOrigin + performance.now() } satisfies KeyMessage);
  // Wake the clock thread now rather than at the end of its 1-20 ms nap.
  Atomics.store(wake, 0, 1);
  Atomics.notify(wake, 0);
}

function scan() {
  if (closing) return;
  let names: string[];
  try {
    names = Input.getPortNames();
  } catch (e) {
    main.postMessage({ type: 'error', message: `cannot list MIDI inputs: ${(e as Error).message}` } satisfies FromInput);
    return;
  }
  const before = [...open.keys()].join('\n');
  for (const [name, input] of open) {
    if (names.includes(name) && !excluded(name)) continue;
    input.closePort();
    open.delete(name);
  }
  names.forEach((name, index) => {
    if (open.has(name) || excluded(name)) return;
    try {
      const input = new Input();
      // Defaults: no sysex, no clock, no active sensing.
      input.on('message', (_delta: number, data: number[]) => receive(data));
      input.openPort(index);
      open.set(name, input);
    } catch (e) {
      main.postMessage({ type: 'error', message: `cannot open MIDI input "${name}": ${(e as Error).message}` } satisfies FromInput);
    }
  });
  // Only when the list changes (and once at the start), so an empty list isn't re-announced every scan.
  if ([...open.keys()].join('\n') !== before || !announced) {
    announced = true;
    main.postMessage({ type: 'inputs', names: [...open.keys()] } satisfies FromInput);
  }
}

main.on('message', (msg: ToInput) => {
  if (msg.type === 'exclude') {
    exclude = msg.names;
    scan();
  } else if (msg.type === 'close') {
    // Close every port before the thread goes: a callback into a dying thread crashes the MIDI library.
    closing = true;
    clearInterval(timer);
    for (const input of open.values()) input.closePort();
    open.clear();
    keys.close();
    main.postMessage({ type: 'closed' } satisfies FromInput);
  }
});

const timer = setInterval(scan, 2000);
scan();
