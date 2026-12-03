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

// Sends one tools/call straight to the Worker's default export, as a client would.
export async function callTool<Structured>(
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResponse<Structured>> {
  const response = await exports.default.fetch("http://localhost/mcp", {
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
  });
  // Read the body before asserting, so a failure shows the server's message
  // (and no response is left unread, which can stall the test runner).
  const body = await response.text();
  expect(response.status, body).toBe(200);
  return JSON.parse(body) as ToolResponse<Structured>;
}
