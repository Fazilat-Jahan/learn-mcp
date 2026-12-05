import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the Workers runtime (workerd), using the same
// wrangler.jsonc as `wrangler dev` and `wrangler deploy`.
export default defineConfig(async () => {
  // The same D1 migrations `wrangler d1 migrations apply` runs, read here in
  // Node.js and applied to each test file's fresh local D1 by test/setup.ts.
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Tests call the Worker as http://localhost, so that is the auth
            // server's URL (and the token audience is http://localhost/mcp).
            BETTER_AUTH_URL: "http://localhost",
            // A fixed, test-only secret: not a real one, and never deployed.
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-000000",
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/setup.ts"],
      // One test file at a time. Each file starts its own Workers runtime with
      // its own local KV and D1 on disk; in parallel on a slow disk (a Windows
      // drive under WSL) they starve each other and the warm-up hooks time out.
      fileParallelism: false,
      // The sign-in flow in the tests hashes passwords (deliberately slow) and
      // makes many D1 round trips.
      testTimeout: 30_000,
      hookTimeout: 60_000,
    },
  };
});
