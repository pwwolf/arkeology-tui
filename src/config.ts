// Settings from the environment. OPENROUTER_API_KEY is read by pi-ai's
// OpenRouter provider itself; a .env in the working directory or the data
// directory is loaded first, so the key can live there.

import { homedir } from 'node:os';
import { join } from 'node:path';
import { Config, Context, Effect, Layer } from 'effect';

export interface ModelRef {
  readonly provider: string;
  readonly modelId: string;
}

export class AppConfig extends Context.Service<
  AppConfig,
  {
    /** Sessions live in `<dataDir>/sessions`. */
    readonly dataDir: string;
    /** The model a new session starts with. */
    readonly model: ModelRef;
    /** Play to the first MIDI output whose name contains this. */
    readonly midiPort: string;
  }
>()('ark/AppConfig') {
  static readonly layer = Layer.effect(
    AppConfig,
    Effect.gen(function* () {
      const dataDir = yield* Config.String('ARK_DATA_DIR').pipe(Config.withDefault(join(homedir(), '.ark-tui')));
      for (const file of ['.env', join(dataDir, '.env')]) loadEnvFile(file);
      const model = yield* Config.String('ARK_MODEL').pipe(Config.withDefault('anthropic/claude-sonnet-5.5'));
      const midiPort = yield* Config.String('ARK_MIDI_PORT').pipe(Config.withDefault('FluidSynth'));
      return { dataDir, model: { provider: 'openrouter', modelId: model }, midiPort };
    }),
  );
}

/** Variables already set win over the file; a missing file is fine. */
function loadEnvFile(file: string) {
  try {
    process.loadEnvFile(file);
  } catch {
    // no such file
  }
}
