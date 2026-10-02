// Other apps' MCP servers, whose tools the agent can use alongside its own:
// a synth that sets up its sounds while ark-tui sends it the notes, so one
// prompt can do both.
//
//   <dataDir>/mcp.json   {"mcpServers": {"arkeology": {"type": "http", "url": "http://127.0.0.1:7878/mcp"}}}
//
// The format is Claude Code's: "http" servers by URL, "stdio" servers by
// command. Each tool reaches the model as "<server>__<tool>". A server that
// isn't running yet is tried again before the next message and with /mcp.

import { Type } from '@earendil-works/pi-ai';
import { type CallToolResult, McpClient, StdioTransport, StreamableHttpTransport, type Tool as McpTool, toLlmContent } from '@earendil-works/pi-mcp';
import { defineExtension, defineTool, section } from '@earendil-works/pi-durable';
import { Context, Data, Effect, FileSystem, Layer, Option, Path, Schema, SubscriptionRef } from 'effect';
import { AppConfig } from './config.ts';

const ServerConfig = Schema.Struct({
  type: Schema.optional(Schema.Literals(['http', 'stdio'])),
  url: Schema.optional(Schema.String),
  headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  command: Schema.optional(Schema.String),
  args: Schema.optional(Schema.Array(Schema.String)),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
type ServerConfig = typeof ServerConfig.Type;

const McpConfigFile = Schema.Struct({ mcpServers: Schema.Record(Schema.String, ServerConfig) });

export class McpError extends Data.TaggedError('McpError')<{ readonly message: string }> {}

export interface ServerStatus {
  readonly name: string;
  readonly connected: boolean;
  readonly tools: number;
  /** Why it isn't connected. */
  readonly error?: string;
}

export type McpExtension = ReturnType<typeof defineExtension>;

export interface McpServersApi {
  /** Each configured server and whether it is connected. */
  readonly status: SubscriptionRef.SubscriptionRef<readonly ServerStatus[]>;
  /** The tools of the connected servers, as one extension; replaced when a server connects. */
  readonly extension: SubscriptionRef.SubscriptionRef<McpExtension>;
  /** Connect the servers that aren't; with `all`, reconnect every one (their tools may have changed). */
  readonly connect: (all: boolean) => Effect.Effect<readonly ServerStatus[]>;
  /** Connect the servers that aren't, at most every few seconds; cheap to call before each message. */
  readonly ensure: Effect.Effect<void>;
}

/** Provider tool names allow 64 characters of [A-Za-z0-9_-]. */
export function toolName(server: string, tool: string): string {
  return `${server}__${tool}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
}

/** Providers want an object schema with properties; MCP servers sometimes leave them out. */
export function toolParameters(tool: Pick<McpTool, 'inputSchema'>): Record<string, unknown> {
  const schema = (tool.inputSchema ?? {}) as Record<string, unknown>;
  return { ...schema, type: 'object', properties: schema.properties ?? {} };
}

/** The text of a failed call, for the model. */
function errorText(result: CallToolResult): string {
  return toLlmContent(result).flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('\n') || 'the tool failed';
}

interface Connection {
  readonly client: McpClient;
  readonly tools: readonly McpTool[];
}

const RETRY_EVERY_MS = 5000;

export class McpServers extends Context.Service<McpServers, McpServersApi>()('ark/McpServers') {
  static readonly layer = Layer.effect(
    McpServers,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { dataDir } = yield* AppConfig;
      const file = path.join(dataDir, 'mcp.json');
      // A broken mcp.json is reported and leaves the other features working.
      let problem: string | undefined;
      const servers = yield* readConfig(fs, file).pipe(
        Effect.catch((e) => {
          problem = e.message;
          return Effect.succeed({} as Record<string, ServerConfig>);
        }),
      );

      const connections = new Map<string, Connection>();
      const configProblem = (): ServerStatus[] => (problem ? [{ name: 'mcp.json', connected: false, tools: 0, error: problem }] : []);
      const status = yield* SubscriptionRef.make<readonly ServerStatus[]>([
        ...configProblem(),
        ...Object.keys(servers).map((name) => ({ name, connected: false, tools: 0 })),
      ]);
      const extension = yield* SubscriptionRef.make<McpExtension>(build(connections));
      let lastTry = 0;

      const open = async (name: string, config: ServerConfig): Promise<Connection> => {
        const client = new McpClient({ name: 'ark-tui', version: '0.1.0' });
        const transport =
          (config.type ?? (config.url ? 'http' : 'stdio')) === 'http'
            ? new StreamableHttpTransport({ url: config.url ?? '', headers: { ...config.headers }, openGetStream: false })
            : new StdioTransport({ command: config.command ?? '', args: [...(config.args ?? [])], env: { ...config.env }, stderr: 'pipe' });
        await client.connect(transport);
        return { client, tools: await client.listTools() };
      };

      const close = (name: string) =>
        Effect.promise(async () => {
          const c = connections.get(name);
          connections.delete(name);
          await c?.client.close().catch(() => {});
        });

      const connectOne = (name: string, config: ServerConfig) =>
        Effect.tryPromise({ try: () => open(name, config), catch: (e) => new McpError({ message: describeError(e) }) }).pipe(
          Effect.timeoutOrElse({ duration: '5 seconds', orElse: () => Effect.fail(new McpError({ message: 'no answer within 5 seconds' })) }),
          Effect.map((c): ServerStatus => {
            connections.set(name, c);
            return { name, connected: true, tools: c.tools.length };
          }),
          Effect.catch((e) => Effect.succeed<ServerStatus>({ name, connected: false, tools: 0, error: e.message })),
        );

      const connect = (all: boolean) =>
        Effect.gen(function* () {
          lastTry = Date.now();
          const results = yield* Effect.forEach(
            Object.entries(servers),
            ([name, config]) =>
              !all && connections.has(name)
                ? Effect.succeed<ServerStatus>({ name, connected: true, tools: connections.get(name)!.tools.length })
                : close(name).pipe(Effect.andThen(connectOne(name, config))),
            { concurrency: 'unbounded' },
          );
          yield* SubscriptionRef.set(status, [...configProblem(), ...results]);
          yield* SubscriptionRef.set(extension, build(connections, reconnect));
          return results;
        });

      // A call that finds its connection dropped (the app restarted) reconnects once and tries again.
      const reconnect = async (name: string): Promise<Connection | undefined> => {
        const config = servers[name];
        if (!config) return undefined;
        await connections.get(name)?.client.close().catch(() => {});
        connections.delete(name);
        try {
          const c = await open(name, config);
          connections.set(name, c);
          return c;
        } catch {
          return undefined;
        }
      };

      yield* Effect.addFinalizer(() => Effect.forEach([...connections.keys()], close, { discard: true }));
      yield* connect(false);

      return {
        status,
        extension,
        connect,
        ensure: Effect.suspend(() =>
          Date.now() - lastTry < RETRY_EVERY_MS || connections.size === Object.keys(servers).length ? Effect.void : Effect.asVoid(connect(false)),
        ),
      };

      /** One extension with every connected server's tools and instructions. */
      function build(conns: Map<string, Connection>, retry?: (name: string) => Promise<Connection | undefined>): McpExtension {
        const tools = [...conns].flatMap(([server, conn]) =>
          conn.tools.map((tool) =>
            defineTool({
              name: toolName(server, tool.name),
              description: `[${server}]${tool.annotations?.destructiveHint ? ' (destructive: only when the user asks for it)' : ''} ${tool.description ?? tool.name}`,
              parameters: Type.Unsafe<Record<string, unknown>>(toolParameters(tool)),
              // Reads can run again after a crash; anything else might change the app twice.
              ...(tool.annotations?.readOnlyHint ? { replay: 'safe' as const } : {}),
              execute: async (args) => {
                const call = (c: Connection) => c.client.callTool(tool.name, args as Record<string, unknown>);
                let current = connections.get(server);
                if (!current) throw new Error(`${server} is not connected. Ask the user to start it; ark-tui reconnects before the next message, or with /mcp.`);
                let result: CallToolResult;
                try {
                  result = await call(current);
                } catch (e) {
                  current = await retry?.(server);
                  if (!current) throw new Error(`${server} stopped answering (${describeError(e)}). Ask the user to check it is running.`);
                  result = await call(current);
                }
                if (result.isError) throw new Error(errorText(result));
                return { content: toLlmContent(result) };
              },
            }),
          ),
        );
        const about = [...conns].map(([server, conn]) => {
          const instructions = conn.client.instructions?.trim();
          return `${server} (tools named ${server}__...)${instructions ? `:\n${instructions}` : ''}`;
        });
        return defineExtension({
          name: 'ark.mcp',
          tools,
          sections: about.length
            ? [
                section(
                  'apps',
                  () =>
                    `Other apps the user runs, with tools you can call:\n\n${about.join('\n\n')}\n\nA device controlled this way still gets its notes from ark-tui over MIDI: to play a track on it, point the track's port (list_midi_ports) and channel at what the device listens on.`,
                ),
              ]
            : [],
        });
      }
    }),
  );
}

/** mcp.json, or no servers when there is none. A broken file is reported, not ignored. */
function readConfig(fs: FileSystem.FileSystem, file: string) {
  return Effect.gen(function* () {
    const text = yield* fs.readFileString(file).pipe(Effect.option);
    if (Option.isNone(text)) return {} as Record<string, ServerConfig>;
    const parsed = yield* Effect.try({ try: () => JSON.parse(text.value) as unknown, catch: (e) => new McpError({ message: `${file} is not JSON: ${describeError(e)}` }) });
    const config = yield* Schema.decodeUnknownEffect(McpConfigFile)(parsed).pipe(
      Effect.mapError((e) => new McpError({ message: `${file}: ${e.message}` })),
    );
    for (const [name, server] of Object.entries(config.mcpServers)) {
      const kind = server.type ?? (server.url ? 'http' : 'stdio');
      if (kind === 'http' ? !server.url : !server.command) {
        return yield* new McpError({ message: `${file}: server "${name}" needs ${kind === 'http' ? 'a url' : 'a command'}` });
      }
    }
    return config.mcpServers;
  });
}

function describeError(e: unknown): string {
  const err = e as { message?: string; cause?: { code?: string; message?: string } };
  if (err?.cause?.code === 'ECONNREFUSED') return 'not running (connection refused)';
  return err?.message ?? String(e);
}
