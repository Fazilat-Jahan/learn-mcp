Live MCP URL: https://learn-mcp-step-01.fazilat-jahan.workers.dev/mcp

# Step 01 notes: Hello World MCP server

A stateless remote MCP server on Cloudflare Workers with two tools:

- `greet`: says hello to a person by name.
- `get_time`: the current date and time, in UTC or a given IANA time zone (for example `Asia/Karachi`).

Files: `src/index.ts` is the Worker entry point (`createMcpHandler` serving `/mcp`), `src/server.ts` builds a new `McpServer` for every request, and `src/tools/` holds one file per tool.

## Run locally

```bash
cd step-01-hello-world
npm install
npm run dev
```

The server is at `http://localhost:8787/mcp`. To inspect it, run `npx @modelcontextprotocol/inspector` in a second terminal, choose the **Streamable HTTP** transport, enter that URL, connect, then list the tools and call each one.

## Test

```bash
npm run typecheck   # regenerates worker-configuration.d.ts, then type-checks src/ and test/
npm test            # Vitest inside the Workers runtime
```

The tests send 20 concurrent `greet` calls and check that every answer has only its own name, and check that `createServer()` builds a new server on each call. The `get_time` tests cover UTC by default, a named zone, an unknown zone (a tool error the model can fix) and input the schema rejects. The first run can take a minute while the runtime warms up.

## Deploy

```bash
npx wrangler login   # once, with the bootcamp-only Cloudflare account
npm run deploy
```

Wrangler prints the `*.workers.dev` URL. Add `/mcp` to it and connect it as a custom connector in Claude and as a custom MCP server in ChatGPT. No secrets are needed in this step.

## Reflection

- **What I learned:** A remote MCP server is just a Worker that answers JSON-RPC POST requests at /mcp, so the browser's GET gives "Method not allowed". The handler is created once, but a new McpServer is built for every request so no caller's data can leak into another's.
- **What was hard, and how I got past it:** Deploying failed until my account had a workers.dev subdomain, and HTTPS took a few minutes to start working. In ChatGPT the model first used web search instead of my get_time tool, so I asked it to call the tool directly.
- **What I will learn next on my own:** How tool names and descriptions make a model choose the right tool, which is what Step 02 is about.
