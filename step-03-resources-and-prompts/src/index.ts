import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Built once when the Worker starts. The handler holds no request data: it only
// knows how to call createServer() for each request, so any copy of the Worker
// can answer any request. It serves the default route, /mcp.
//
// When a note is created or deleted, handler.notify.resourcesChanged() sends
// notifications/resources/list_changed to every subscriptions/listen stream
// open on THIS handler, in THIS copy of the Worker. Listeners on other copies
// don't hear it, which is fine: it is only a hint to re-list, and
// resources/list is always correct. (Steps 11 and 15 reach every listener.)
// The arrow reads `handler` only when a note changes, long after it is set.
const handler = createMcpHandler(() =>
  createServer({ onNotesChanged: () => handler.notify.resourcesChanged() }),
);

// Export an object with fetch, not the handler itself: Wrangler treats a
// function default export as a WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
