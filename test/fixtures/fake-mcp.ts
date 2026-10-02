// A minimal MCP server over stdio for tests: one read tool, one tool that
// changes something, and one that fails.
import { createInterface } from 'node:readline';

let level = 0;
const tools = [
  { name: 'get_level', description: 'The level', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
  { name: 'set_level', description: 'Set the level', inputSchema: { type: 'object', properties: { level: { type: 'number' } }, required: ['level'] } },
  { name: 'broken', description: 'Always fails', inputSchema: { type: 'object', properties: {} } },
];
const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (msg.id === undefined) continue;
  const reply = (result: unknown) => send({ jsonrpc: '2.0', id: msg.id, result });
  if (msg.method === 'initialize') {
    reply({ protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' }, instructions: 'A fake device with a level from 0 to 10.' });
  } else if (msg.method === 'tools/list') reply({ tools });
  else if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params;
    if (name === 'get_level') reply({ content: [{ type: 'text', text: `level ${level}` }] });
    else if (name === 'set_level') {
      level = args.level;
      reply({ content: [{ type: 'text', text: `level is now ${level}` }] });
    } else reply({ content: [{ type: 'text', text: 'the device is on fire' }], isError: true });
  } else send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `no method ${msg.method}` } });
}
