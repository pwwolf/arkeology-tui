// The language models the agent can use: OpenRouter's catalog. A service, so
// tests can provide a scripted model instead.

import { createModels, type MutableModels } from '@earendil-works/pi-ai/models';
import { openrouterProvider } from '@earendil-works/pi-ai/providers/openrouter';
import { Context, Layer } from 'effect';

export class Models extends Context.Service<Models, MutableModels>()('ark/Models') {
  static readonly layer = Layer.sync(Models, () => {
    const models = createModels();
    models.setProvider(openrouterProvider());
    return models;
  });
}
