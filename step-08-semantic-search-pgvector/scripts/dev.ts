// `npm run dev`: starts `wrangler dev` with the Hyperdrive binding pointed at
// the dev-08 branch, as stockroom_connector.
//
// Locally there is no Hyperdrive service, so Wrangler connects the HYPERDRIVE
// binding straight to the database named in
// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE. Wrangler reads that
// only from the environment, so this builds it in memory from .dev.vars (the
// dev branch's host and the connector's password) and hands it to Wrangler,
// rather than storing a second full connection string, password included, in
// a file. The dev server therefore runs with exactly the rights the deployed
// Worker has: no BYPASSRLS, no schema changes.
import { spawn } from "node:child_process";
import { connectorConnectionString } from "./lib/env.ts";

const child = spawn("npx", ["wrangler", "dev", ...process.argv.slice(2)], {
  stdio: "inherit",
  env: {
    ...process.env,
    // Neon's pooled host, as in vitest.config.ts: locally there is no
    // Hyperdrive pool, and the direct host drops some rapid connections.
    CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: connectorConnectionString("dev", { direct: false }),
    // The enterprise tier's own database on the dev branch.
    CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE: connectorConnectionString("dev", {
      direct: false,
      database: "enterprise",
    }),
  },
});
child.on("exit", (code) => process.exit(code ?? 0));
