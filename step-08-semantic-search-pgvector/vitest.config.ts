import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { connectionString, connectorConnectionString } from "./scripts/lib/env.ts";

// Runs the tests inside the Workers runtime (workerd), using the same
// wrangler.jsonc as `wrangler dev` and `wrangler deploy`.
export default defineConfig(async () => {
  // The Worker reaches Neon only through its HYPERDRIVE binding. In tests
  // there is no Hyperdrive service, so the binding connects straight to the
  // step-08-test branch as stockroom_connector: the tools run with exactly the
  // rights they have in production (no BYPASSRLS, no schema changes). Wrangler
  // reads this variable from the environment only, so it is set here, in
  // memory, rather than written to a file with the password in it.
  // Locally there is no Hyperdrive pool: Wrangler opens a fresh connection to
  // Neon for every query, and Neon's DIRECT endpoint dropped about one in ten
  // of those rapid local connections ("Connection terminated unexpectedly"),
  // so local runs use Neon's pooled host. The deployed Hyperdrive config uses
  // the direct host, because there Hyperdrive itself is the pool.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = connectorConnectionString("test", { direct: false });
  // The enterprise tier's dedicated database: the `enterprise` database on the
  // same test branch, also rebuilt by test/global-setup.ts on every run.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE = connectorConnectionString("test", {
    direct: false,
    database: "enterprise",
  });

  // The same D1 migrations `wrangler d1 migrations apply` runs, read here in
  // Node.js and applied to each test file's fresh local D1 by test/setup.ts.
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        // No remote bindings: the AI binding (Workers AI) would otherwise need
        // a Cloudflare login and the network on every run. The tests embed
        // with the deterministic test embedder instead (EMBEDDER below), so
        // they run the same offline, in CI and on a slow connection.
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Tests call the Worker as http://localhost, so that is the auth
            // server's URL (and the token audience is http://localhost/mcp).
            BETTER_AUTH_URL: "http://localhost",
            // A fixed, test-only secret: not a real one, and never deployed.
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-000000",
            // The test embedder ("test-lexicon-v1", src/search/lexicon-embedder.ts):
            // same text, same numbers, no network. It proves the wiring (company
            // filter, citations, threshold), not the model's quality; that is
            // measured with bge-m3 by npm run eval:retrieval.
            EMBEDDER: "test",
            // A real Postgres, not a mock: the step-08-test Neon branch, which
            // test/global-setup.ts rebuilds from the migrations before the run.
            // This is the OWNER role, which on Neon has BYPASSRLS: only the
            // tests' own setup and the query check (test/query-check.test.ts)
            // use it, never the Worker. Test-only, so it isn't in wrangler.jsonc.
            OWNER_DATABASE_URL: connectionString("test"),
            // The dedicated (enterprise) test database, as its owner.
            OWNER_ENTERPRISE_DATABASE_URL: connectionString("test", "enterprise"),
          },
        },
      }),
    ],
    test: {
      globalSetup: ["./test/global-setup.ts"],
      setupFiles: ["./test/setup.ts"],
      // One test file at a time. Each file starts its own Workers runtime with
      // its own local D1 on disk; in parallel on a slow disk (a Windows drive
      // under WSL) they starve each other and the warm-up hooks time out. It
      // also keeps the files from racing each other on the shared test branch.
      fileParallelism: false,
      // The sign-in flow in the tests hashes passwords (deliberately slow) and
      // makes many D1 round trips; every tool call opens a connection to Neon.
      testTimeout: 30_000,
      // Run a failed test up to twice more. From this WSL machine, about one
      // new connection to Neon in ten times out (measured: 3 of 40 on the
      // pooled host), so a long run loses a few tests to "the sales database
      // didn't respond" with nothing wrong in the code. A real bug, including
      // each planted bug in NOTES.md, fails the same way on every attempt, so
      // it still fails the run.
      retry: 2,
      // pg-cloudflare 1.4.1 (the socket adapter pg uses on Workers) keeps
      // reading after client.end() and can reject with "This socket has been
      // closed" once pg has already removed its error listener. Every query
      // has finished by then, so no test result depends on it, but Vitest
      // would still mark the run as failed. Ignore exactly that error from
      // exactly that file; any other unhandled error still fails the run.
      onUnhandledError(error) {
        const fromPgCloudflare = (error.stack ?? "").includes("pg-cloudflare");
        if (error.message === "This socket has been closed." && fromPgCloudflare) return false;
      },
      hookTimeout: 60_000,
    },
  };
});
