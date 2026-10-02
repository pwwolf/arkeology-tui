import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeComposer } from '../src/tools.ts';

test('every tool takes an object, as every provider requires', () => {
  const { tools } = makeComposer({ play: async () => '', playPattern: async () => '', stop: async () => '', ports: async () => '' }) as unknown as { tools: { name: string; parameters: { type?: string } }[] };
  assert.ok(tools.length > 0);
  for (const tool of tools) assert.equal(tool.parameters.type, 'object', `${tool.name}: ${JSON.stringify(tool.parameters)}`);
});
