import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NodeServices } from '@effect/platform-node';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { Effect, Layer, SubscriptionRef } from 'effect';
import { AppConfig } from '../src/config.ts';
import { McpServers, toolName, toolParameters } from '../src/mcp.ts';

const fake = fileURLToPath(new URL('./fixtures/fake-mcp.ts', import.meta.url));

/** McpServers over a data directory holding this mcp.json. */
function withServers<A>(config: unknown, body: (mcp: McpServers['Service']) => Effect.Effect<A>) {
  const dataDir = mkdtempSync(join(tmpdir(), 'ark-mcp-'));
  writeFileSync(join(dataDir, 'mcp.json'), typeof config === 'string' ? config : JSON.stringify(config));
  const appConfig = Layer.succeed(AppConfig, { dataDir, model: { provider: 'faux', modelId: 'faux-1' }, midiPort: 'none' });
  const layer = McpServers.layer.pipe(Layer.provide([appConfig, NodeServices.layer]));
  const program = Effect.gen(function* () {
    return yield* body(yield* McpServers);
  });
  return Effect.runPromise(program.pipe(Effect.provide(layer)));
}

test('tool names and parameters providers accept', () => {
  assert.equal(toolName('arkeology', 'set_params'), 'arkeology__set_params');
  assert.equal(toolName('my synth', 'a.b'), 'my_synth__a_b');
  assert.deepEqual(toolParameters({ inputSchema: { type: 'object' } } as never), { type: 'object', properties: {} });
});

test("an app's tools, called by the agent", async () => {
  await withServers({ mcpServers: { fake: { command: process.execPath, args: [fake] } } }, (mcp) =>
    Effect.promise(async () => {
      const [status] = await Effect.runPromise(SubscriptionRef.get(mcp.status));
      assert.deepEqual(status, { name: 'fake', connected: true, tools: 3 });

      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const registry = createRegistry();
      registry.install(await Effect.runPromise(SubscriptionRef.get(mcp.extension)));
      const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
      const root = await harness.root(context, { agent: { model: { provider: 'faux', modelId: 'faux-1' } } });
      let prompt = '';
      faux.setResponses([
        (request) => {
          prompt = JSON.stringify(request.messages.filter((m) => m.role === 'system'));
          return fauxAssistantMessage(fauxToolCall('fake__set_level', { level: 7 }), { stopReason: 'toolUse' });
        },
        fauxAssistantMessage(fauxToolCall('fake__broken', {}), { stopReason: 'toolUse' }),
        fauxAssistantMessage('Done.'),
      ]);
      await (await root.submit({ type: 'input', content: 'turn it up to 7' }, context)).wait(context);
      // The server's own instructions reach the model.
      assert.match(prompt, /A fake device with a level from 0 to 10/);
      const page = await root.entries({}, 50, undefined, context);
      const results = [...page.items]
        .reverse()
        .flatMap((e) => (e.kind === 'pi.tool-result' ? [e.model![0] as any] : []))
        .map((m) => ({ error: m.isError, text: m.content.map((c: any) => c.text).join('') }));
      assert.deepEqual(results[0], { error: false, text: 'level is now 7' });
      // A failed call reaches the model as an error with the app's own message.
      assert.equal(results[1].error, true);
      assert.match(results[1].text, /the device is on fire/);
      await harness.close(context);
    }),
  );
});

test('an app that is not running is reported, and its tools are absent', async () => {
  await withServers({ mcpServers: { synth: { type: 'http', url: 'http://127.0.0.1:9/mcp' } } }, (mcp) =>
    Effect.gen(function* () {
      const [status] = yield* SubscriptionRef.get(mcp.status);
      assert.equal(status.connected, false);
      assert.match(status.error ?? '', /not running|refused|fetch failed/);
      assert.deepEqual((yield* SubscriptionRef.get(mcp.extension)).tools, []);
    }),
  );
});

test('a broken mcp.json is reported without stopping anything', async () => {
  await withServers('{"mcpServers": {"x": {"type": "http"}}}', (mcp) =>
    Effect.gen(function* () {
      const [status] = yield* SubscriptionRef.get(mcp.status);
      assert.equal(status.name, 'mcp.json');
      assert.match(status.error ?? '', /server "x" needs a url/);
    }),
  );
});
