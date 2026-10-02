import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { UsageState } from '@earendil-works/pi-durable';
import { totalCost } from '../src/tui.ts';

const usage = (total: number) => ({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total } });

test('priced models add up', () => {
  const state = { models: { 'openrouter/anthropic/claude-sonnet-5.5': usage(0.042) }, tools: {} } as unknown as UsageState;
  assert.equal(totalCost(state), '$0.042');
});

test("a router's placeholder price (-1 per token) is left out and marked unknown", () => {
  const state = {
    models: { 'openrouter/anthropic/claude-sonnet-5.5': usage(0.042), 'openrouter/typesafe/jev-router': usage(-10397.011) },
    tools: {},
  } as unknown as UsageState;
  assert.equal(totalCost(state), '$0.042+?');
});
