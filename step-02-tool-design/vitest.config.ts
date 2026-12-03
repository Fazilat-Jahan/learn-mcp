import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the Workers runtime (workerd), using the same
// wrangler.jsonc as `wrangler dev` and `wrangler deploy`.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
  test: {
    // One test file at a time. Each file starts its own Workers runtime with
    // its own local KV on disk; in parallel on a slow disk (a Windows drive
    // under WSL) they starve each other and the warm-up hooks time out.
    fileParallelism: false,
  },
});
