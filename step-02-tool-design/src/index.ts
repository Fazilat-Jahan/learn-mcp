import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Built once when the Worker starts. The handler holds no request data: it only
// knows how to call createServer() for each request, so any copy of the Worker
// can answer any request. It serves the default route, /mcp.
const handler = createMcpHandler(createServer);

// Export an object with fetch, not the handler itself: Wrangler treats a
// function default export as a WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
