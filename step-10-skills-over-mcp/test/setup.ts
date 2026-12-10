import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Each test file gets an empty local D1. Create Better Auth's tables in it from
// the same migration files that `npm run db:migrate:local` and
// `npm run db:migrate:remote` apply. Already-applied migrations are skipped.
await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
