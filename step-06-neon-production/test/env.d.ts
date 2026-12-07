import type { D1Migration } from "cloudflare:test";

// The test-only binding vitest.config.ts adds.
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      // The test branch as its owner (BYPASSRLS). Setup and the query check only.
      OWNER_DATABASE_URL: string;
    }
  }
}
