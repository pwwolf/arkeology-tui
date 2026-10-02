// Encrypted reasoning from earlier turns, removed before each request.
//
// Reasoning models (OpenAI's, behind routers like typesafe/jev-router) return
// their reasoning encrypted, and only the provider that wrote it can read it
// back. pi-ai replays it with every request and only drops it when the model
// changes, but a router keeps one model id while OpenRouter moves between
// providers (OpenAI, Azure) on failures. Once the history holds reasoning
// from two providers, no provider can take the request.
//
// Earlier turns' reasoning is not needed again: their answers and tool results
// stay. The current turn's is kept, so a model keeps its train of thought
// across its own tool calls.

import type { AssistantMessage, Message } from '@earendil-works/pi-ai';

export function dropEarlierReasoning(messages: readonly Message[]): readonly Message[] {
  const turn = messages.findLastIndex((m) => m.role === 'user');
  if (turn <= 0) return messages;
  return messages.map((m, i) => {
    if (i >= turn || m.role !== 'assistant') return m;
    const content: AssistantMessage['content'] = m.content.flatMap((block): AssistantMessage['content'] => {
      if (block.type === 'thinking') return [];
      if (block.type === 'toolCall' && block.thoughtSignature !== undefined) {
        const { thoughtSignature: _, ...rest } = block;
        return [rest];
      }
      return [block];
    });
    const same = content.length === m.content.length && content.every((b, j) => b === m.content[j]);
    return same ? m : ({ ...m, content } satisfies AssistantMessage);
  });
}
