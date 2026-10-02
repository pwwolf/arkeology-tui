import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Message } from '@earendil-works/pi-ai';
import { dropEarlierReasoning } from '../src/reasoning.ts';

const user = (text: string) => ({ role: 'user', content: text, timestamp: 0 }) as Message;
const assistant = (provider: string) =>
  ({
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'hmm', thinkingSignature: `{"encrypted":"${provider}"}` },
      { type: 'text', text: 'ok' },
      { type: 'toolCall', id: 't1', name: 'get_song', arguments: {}, thoughtSignature: `enc-${provider}` },
    ],
  }) as unknown as Message;

test("earlier turns lose their encrypted reasoning; the current turn's stays", () => {
  const out = dropEarlierReasoning([user('one'), assistant('azure'), user('two'), assistant('openai')]);
  assert.deepEqual((out[1] as any).content, [
    { type: 'text', text: 'ok' },
    { type: 'toolCall', id: 't1', name: 'get_song', arguments: {} },
  ]);
  // The current turn, after the last user message, is untouched.
  assert.equal((out[3] as any).content.length, 3);
  assert.match(JSON.stringify(out), /openai/);
  assert.doesNotMatch(JSON.stringify(out), /azure/);
});

test('a first turn is left alone', () => {
  const messages = [user('one'), assistant('openai')];
  assert.equal(dropEarlierReasoning(messages), messages);
});
