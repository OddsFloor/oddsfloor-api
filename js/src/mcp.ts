// The OddsFloor MCP server: the odds API as tools an AI assistant can call (Claude Desktop, Claude Code, Cursor and any
// other MCP client), over stdio, with the user's own key from ODDSFLOOR_API_KEY.
//
// No dependency beyond this library. The protocol is JSON-RPC 2.0, one message per line on stdin and stdout, and this
// speaks both eras of it (modelcontextprotocol.io/specification, "Versioning and Compatibility"):
//   - legacy, 2024-11-05 to 2025-11-25: the client opens with `initialize` and the server answers with the version it
//     speaks, then `tools/list` and `tools/call`;
//   - modern, 2026-07-28: no handshake. Every request carries its version in `_meta`, `server/discover` says what the
//     server speaks, and every result carries `resultType`. A version this doesn't speak is refused with -32022 and the
//     list of the ones it does.
//
// The key is never written anywhere: not to stdout, not to stderr, not in an error. Every line out is scrubbed of it
// anyway, in case an error message ever carried it.

import { createInterface } from "node:readline";
import { Client } from "./client.js";
import { TOOLS, checkArgs, compact, describeError, render } from "./mcp-tools.js";
import { VERSION } from "./version.js";

export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
export const MODERN_VERSIONS = ["2026-07-28"];
const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_SERVER = "io.modelcontextprotocol/serverInfo";
const UNSUPPORTED_PROTOCOL_VERSION = -32022;

const SERVER_INFO = { name: "oddsfloor", title: "OddsFloor odds API", version: VERSION };

const INSTRUCTIONS = [
  "Sportsbook and exchange prices from the OddsFloor odds API, pregame and in-play, on the user's own API key.",
  "Start with list_leagues or list_events to get league slugs and event ids, then get_odds, get_best_prices or get_event_odds for pregame prices, and get_live_odds once a game has started.",
  "Prices are American odds (american) with the decimal beside them. Times are UTC. A price's readAt is when its book's prices for that game last changed, not when we last read it.",
  "To keep answers small, the odds tools default to moneyline, spread and total and each book's main line, and leave a price's player fields and line out when they're empty. An answer that's still too big is cut, with a truncated note saying how much was left out and how to narrow the ask.",
  "Docs: https://oddsfloorapi.com/api-docs",
].join(" ");

/** what the server reads from its environment */
export interface McpOptions {
  apiKey?: string;
  baseUrl?: string;
  maxChars?: number;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  log?: (line: string) => void;
}

type Id = string | number;
type Message = { jsonrpc?: string; id?: Id | null; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };

class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
  }
}

export const DEFAULT_MAX_CHARS = 60_000;

/** the options as the environment gives them: ODDSFLOOR_API_KEY (or the library's ODDSFLOOR_KEY), ODDSFLOOR_BASE_URL, ODDSFLOOR_MCP_MAX_CHARS */
export function optionsFromEnv(env: NodeJS.ProcessEnv = process.env): McpOptions {
  const max = Number(env.ODDSFLOOR_MCP_MAX_CHARS);
  return {
    apiKey: env.ODDSFLOOR_API_KEY?.trim() || env.ODDSFLOOR_KEY?.trim() || undefined,
    baseUrl: env.ODDSFLOOR_BASE_URL?.trim() || undefined,
    maxChars: Number.isFinite(max) && max >= 2_000 ? Math.floor(max) : DEFAULT_MAX_CHARS,
  };
}

/** Runs the server until stdin closes. Resolves when it has stopped. */
export function runMcpServer(options: McpOptions = optionsFromEnv()): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const key = options.apiKey;
  const scrub = (text: string) => (key ? text.split(key).join("[your key]") : text);
  const log = (line: string) => (options.log ?? ((l: string) => process.stderr.write(`${l}\n`)))(scrub(line));
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;

  let client: Client | null = null;
  let clientError: string | null = null;
  if (!key) {
    clientError = "No API key. Set ODDSFLOOR_API_KEY in this MCP server's env to your OddsFloor key. Keys, and a free 3-day trial key, are at https://oddsfloorapi.com/";
  } else {
    try {
      // A 429 comes back to the assistant at once with its wait, rather than this call sitting out up to a minute.
      client = new Client({ apiKey: key, baseUrl: options.baseUrl, retryOn429: false });
    } catch (error) {
      clientError = `The server can't start its client: ${describeError(error)}`;
    }
  }
  log(`oddsfloor mcp ${VERSION}: ready on stdio${key ? "" : " (no ODDSFLOOR_API_KEY set: every call will say so)"}`);

  const send = (msg: unknown) => {
    output.write(`${scrub(JSON.stringify(msg))}\n`);
  };
  const cancelled = new Set<Id>();
  const pending = new Set<Id>();
  let inFlight = 0;
  let closing = false;
  let done: () => void = () => {};
  const finished = new Promise<void>((resolve) => { done = resolve; });
  const maybeFinish = () => { if (closing && inFlight === 0) done(); };

  /** the result's era fields: a modern request gets resultType and the server's name on every result */
  const shape = (modern: boolean, result: Record<string, unknown>, cacheable = false) =>
    modern
      ? { ...result, resultType: "complete", ...(cacheable ? { ttlMs: 3_600_000, cacheScope: "public" } : {}), _meta: { [META_SERVER]: SERVER_INFO } }
      : result;

  const toolList = TOOLS.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: { title: t.title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }));

  async function callTool(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const name = params.name;
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) throw new RpcError(-32602, `Unknown tool: ${String(name)}. tools/list names them.`);
    const fail = (text: string) => ({ content: [{ type: "text", text }], isError: true });
    let args;
    try {
      args = checkArgs(tool, params.arguments);
    } catch (error) {
      return fail(describeError(error));
    }
    if (!client) return fail(clientError ?? "No client.");
    try {
      const { body, fit } = await tool.run(client, args);
      return { content: [{ type: "text", text: render(compact(body), fit, maxChars) }] };
    } catch (error) {
      return fail(describeError(error));
    }
  }

  async function handle(msg: Message): Promise<unknown> {
    const method = msg.method!;
    const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;
    const meta = (params._meta && typeof params._meta === "object" ? params._meta : {}) as Record<string, unknown>;
    const asked = meta[META_VERSION];
    let modern = false;
    if (asked !== undefined && method !== "initialize") {
      if (typeof asked === "string" && MODERN_VERSIONS.includes(asked)) modern = true;
      else if (!(typeof asked === "string" && LEGACY_VERSIONS.includes(asked))) {
        throw new RpcError(UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", {
          supported: [...MODERN_VERSIONS, ...LEGACY_VERSIONS],
          requested: asked,
        });
      }
    }
    switch (method) {
      case "initialize": {
        const want = params.protocolVersion;
        const protocolVersion = typeof want === "string" && LEGACY_VERSIONS.includes(want) ? want : LEGACY_VERSIONS[0];
        return { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS };
      }
      case "server/discover":
        return shape(true, {
          supportedVersions: [...MODERN_VERSIONS, ...LEGACY_VERSIONS],
          capabilities: { tools: {} },
          instructions: INSTRUCTIONS,
        }, true);
      case "ping":
        return shape(modern, {});
      case "tools/list":
        return shape(modern, { tools: toolList }, true);
      case "tools/call":
        return shape(modern, await callTool(params));
      default:
        throw new RpcError(-32601, `Method not found: ${method}`);
    }
  }

  function onNotification(msg: Message) {
    if (msg.method === "notifications/cancelled") {
      const id = (msg.params as { requestId?: Id } | undefined)?.requestId;
      // only a request still being worked on: an id is free to come again once its answer has gone
      if (id !== undefined && pending.has(id)) cancelled.add(id);
    }
    // notifications/initialized and the rest need no answer
  }

  /** one request's response, or null when it was cancelled */
  async function onRequest(msg: Message): Promise<unknown> {
    const id = msg.id as Id;
    pending.add(id);
    try {
      const result = await handle(msg);
      return cancelled.delete(id) ? null : { jsonrpc: "2.0", id, result };
    } catch (error) {
      if (cancelled.delete(id)) return null;
      if (error instanceof RpcError) {
        return { jsonrpc: "2.0", id, error: { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) } };
      }
      log(`internal error on ${msg.method}: ${error instanceof Error ? error.message : String(error)}`);
      return { jsonrpc: "2.0", id, error: { code: -32603, message: "Internal error" } };
    } finally {
      pending.delete(id);
    }
  }

  /** one message's response: null for a notification, a cancelled request, or a response sent to us */
  async function onMessage(msg: unknown): Promise<unknown> {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
    const m = msg as Message;
    if (typeof m.method !== "string") return null; // a response to us: we send no requests, so there's nothing to match
    const hasId = typeof m.id === "string" || typeof m.id === "number";
    if (hasId) return onRequest(m);
    if (m.id === undefined) { onNotification(m); return null; }
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: id is a string or a number" } };
  }

  /** a line's work, counted so closing stdin waits for the answers already being worked on */
  function track(work: Promise<void>) {
    inFlight++;
    void work.finally(() => { inFlight--; maybeFinish(); });
  }

  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on("line", (line) => {
    const text = line.trim();
    if (!text) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: each line is one JSON-RPC message" } });
      return;
    }
    if (Array.isArray(parsed)) {
      // a batch (2025-03-26 allowed them): one array back, with an answer for each request in it
      const batch = parsed;
      if (!batch.length) { send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: an empty batch" } }); return; }
      track(Promise.all(batch.map(onMessage)).then((all) => { const out = all.filter((r) => r !== null); if (out.length) send(out); }));
      return;
    }
    track(onMessage(parsed).then((r) => { if (r !== null) send(r); }));
  });
  lines.on("close", () => {
    closing = true;
    maybeFinish();
    // stdin closed is the client's way to stop us: answers still on their way get 2 seconds, not a request's whole timeout
    setTimeout(done, 2_000).unref();
  });
  return finished;
}
