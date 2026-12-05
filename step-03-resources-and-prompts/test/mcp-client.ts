import { exports } from "cloudflare:workers";
import { expect } from "vitest";

// Every MCP request on the 2026-07-28 protocol carries its version, client info
// and capabilities in _meta, because there is no initialize handshake.
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

export interface ToolResponse<Structured> {
  jsonrpc: "2.0";
  id: number;
  result?: {
    content: { type: string; text: string }[];
    structuredContent?: Structured;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

export interface ListedTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

// Sends tools/list, the request a client makes to learn the tools, their
// schemas and their annotations before showing them to the model.
export async function listTools(): Promise<ListedTool[]> {
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/list",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } }),
  });
  const body = await response.text();
  expect(response.status, body).toBe(200);
  return (JSON.parse(body) as { result: { tools: ListedTool[] } }).result.tools;
}

// Anything that answers an HTTP request: the Worker itself by default, or a
// handler a test builds around a fake store.
export type Fetcher = (request: Request) => Promise<Response>;
const theWorker: Fetcher = (request) => exports.default.fetch(request);

// Sends one tools/call straight to the Worker's default export, as a client would.
export async function callTool<Structured>(
  id: number,
  name: string,
  args: Record<string, unknown>,
  fetcher: Fetcher = theWorker,
): Promise<ToolResponse<Structured>> {
  const response = await fetcher(new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      // A direct call skips the network, so nothing fills in Host. The handler
      // refuses requests without an allowed Host (localhost or *.workers.dev
      // by default) to block DNS-rebinding attacks.
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args, _meta: META },
    }),
  }));
  // Read the body before asserting, so a failure shows the server's message
  // (and no response is left unread, which can stall the test runner).
  const body = await response.text();
  expect(response.status, body).toBe(200);
  return JSON.parse(body) as ToolResponse<Structured>;
}

export interface RpcResponse<Result> {
  jsonrpc: "2.0";
  id: number;
  result?: Result;
  error?: { code: number; message: string; data?: unknown };
}

// The standard headers every modern request carries. Mcp-Name mirrors
// params.name (tools/call, prompts/get) or params.uri (resources/read); the
// server checks it against the body.
export function mcpRequest(id: number, method: string, params: Record<string, unknown>, name?: string): Request {
  const headers: Record<string, string> = {
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  };
  if (name !== undefined) headers["Mcp-Name"] = name;
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: META } }),
  });
}

// Sends any request (resources/list, resources/read, prompts/get, ...) and
// returns the JSON-RPC response, result or error.
export async function rpc<Result>(
  id: number,
  method: string,
  params: Record<string, unknown> = {},
  name?: string,
  fetcher: Fetcher = theWorker,
): Promise<RpcResponse<Result>> {
  const response = await fetcher(mcpRequest(id, method, params, name));
  const body = await response.text();
  expect(response.status, body).toBe(200);
  return JSON.parse(body) as RpcResponse<Result>;
}
