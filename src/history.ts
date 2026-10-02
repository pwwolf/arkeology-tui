// What you've typed at the prompt, kept across runs like a shell's history:
// one JSON string per line in <dataDir>/history, shared by every session.
// It's a convenience: if the file can't be read or written, the prompt still works.

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** As many as the editor keeps. */
const KEEP = 100;
/** The file is trimmed back to KEEP lines once it grows past this. */
const TRIM_AT = 1000;

export class PromptHistory {
  readonly #file: string;

  constructor(dataDir: string) {
    this.#file = join(dataDir, 'history');
  }

  /** The most recent entries, oldest first. */
  load(): string[] {
    try {
      return this.#lines().slice(-KEEP).flatMap((line) => {
        try {
          const text = JSON.parse(line);
          return typeof text === 'string' && text.trim() ? [text] : [];
        } catch {
          return [];
        }
      });
    } catch {
      return [];
    }
  }

  add(text: string): void {
    if (!text.trim()) return;
    try {
      appendFileSync(this.#file, `${JSON.stringify(text)}\n`);
      const lines = this.#lines();
      if (lines.length > TRIM_AT) writeFileSync(this.#file, `${lines.slice(-KEEP).join('\n')}\n`);
    } catch {
      // History is a convenience.
    }
  }

  #lines(): string[] {
    return readFileSync(this.#file, 'utf8').split('\n').filter(Boolean);
  }
}
