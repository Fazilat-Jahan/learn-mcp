// Serves preview/, a local test host for the widgets (see preview/host.ts),
// on http://localhost:5174. It builds the widgets first if they changed.
//
//   npm run widgets:preview
//
// Only on your own machine: Vite listens on localhost alone.
import path from "node:path";
import { createServer } from "vite";

const root = path.join(import.meta.dirname, "..");
const server = await createServer({
  root: path.join(root, "preview"),
  configFile: false,
  server: { host: "localhost", port: 5174, strictPort: true, fs: { allow: [root] } },
  logLevel: "info",
});
await server.listen();
server.printUrls();
