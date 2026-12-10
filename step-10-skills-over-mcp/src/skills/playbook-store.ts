// Reads and saves the caller's company's playbook in Neon. The company comes
// only from the tenant context (the verified token), and every query runs
// inside forTenant, so row-level security limits it to that company too.
import type { Database, TenantContext } from "../db/client";
import { type Playbook, type PlaybookInput, type PlaybookRow, SELECT_PLAYBOOK_SQL, toPlaybook, UPSERT_PLAYBOOK_SQL, upsertParams } from "./playbook";

// The playbook, or null if no admin has set one.
export async function loadPlaybook(db: Database, ctx: TenantContext): Promise<Playbook | null> {
  const rows = await db.forTenant(ctx, (query) => query<PlaybookRow>(SELECT_PLAYBOOK_SQL, [ctx.orgId]));
  return rows[0] === undefined ? null : toPlaybook(rows[0]);
}

// Replaces all three lists and bumps the revision.
export async function savePlaybook(db: Database, ctx: TenantContext, input: PlaybookInput): Promise<Playbook> {
  const [row] = await db.forTenant(ctx, (query) => query<PlaybookRow>(UPSERT_PLAYBOOK_SQL, upsertParams(ctx.orgId, input, ctx.userId)), { readOnly: false });
  return toPlaybook(row!);
}
