// Used ONLY by Better Auth's CLI to generate the D1 schema:
//
//   npm run auth:generate
//
// The CLI runs in Node.js, outside the Workers runtime, so it can't reach the
// D1 binding. Instead it gets an empty in-memory SQLite database (D1 is SQLite)
// and the same createAuth the Worker uses, so the generated SQL matches the
// plugins that actually run. The URL and secret are placeholders: the CLI
// only reads the configuration and never signs anything. Never deployed.
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./src/auth/auth";

export const auth = createAuth({
  // Not a D1Database, but Better Auth accepts both: it detects SQLite from the
  // object's methods. The cast is safe because the CLI only reads the schema
  // and never runs the code that queries D1 directly.
  database: new DatabaseSync(":memory:") as unknown as D1Database,
  baseURL: "http://localhost:8787",
  secret: "cli-placeholder-secret-not-used-for-anything-0000",
});
