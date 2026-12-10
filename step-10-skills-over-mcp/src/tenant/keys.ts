import { z } from "zod";
import type { TenantContext } from "./context";

// Tenant-scoped names. Everything this server stores or sends outside a
// Postgres transaction (KV entries, Durable Objects, queue messages, Workflow
// runs, tasks, events) is named or stamped with the company from the tenant
// context, using ONLY these helpers, so two companies can never share an entry
// and no name is ever built from tool input (book lesson 18.12).

// Better Auth IDs are letters and digits; allow - and _ too. No ":" in an ID or
// a key part, so nothing can smuggle in a second "org:<other>:" segment.
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const PART = /^[A-Za-z0-9_.-]{1,128}$/;

function checkId(kind: string, value: string): string {
  if (!ID.test(value)) throw new Error(`Invalid ${kind} for a tenant-scoped name.`);
  return value;
}

// A Workers KV key: org:<orgId>:<part>:<part>...
//   tenantKey(ctx, "settings")        -> "org:abc:settings"
//   tenantKey(ctx, "cache", "report") -> "org:abc:cache:report"
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company.");
  for (const part of parts) {
    if (!PART.test(part)) throw new Error(`Invalid key part ${JSON.stringify(part)}: letters, digits, '.', '_' and '-' only.`);
  }
  return `org:${checkId("company ID", ctx.orgId)}:${parts.join(":")}`;
}

// A Durable Object name (step 11 on): per user by default, or company-wide.
//   tenantObjectName(ctx)            -> "org:abc:user:u1"
//   tenantObjectName(ctx, "company") -> "org:abc"
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">, scope: "user" | "company" = "user"): string {
  const org = `org:${checkId("company ID", ctx.orgId)}`;
  return scope === "company" ? org : `${org}:user:${checkId("user ID", ctx.userId)}`;
}

// The tenant envelope: carried by every queue message, Workflow run, task and
// event (steps 12 to 15), and RE-CHECKED by whatever handles it, because the
// user may have been removed or demoted since the request that started it.
export const tenantEnvelopeSchema = z.strictObject({
  orgId: z.string().regex(ID),
  userId: z.string().regex(ID),
  requestId: z.string().min(1).max(128),
});
export type TenantEnvelope = Readonly<z.infer<typeof tenantEnvelopeSchema>>;

export function tenantEnvelope(ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">): TenantEnvelope {
  return tenantEnvelopeSchema.parse({ orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId });
}

// For handlers: a message from a queue is untrusted input until it parses.
export function parseTenantEnvelope(value: unknown): TenantEnvelope {
  return tenantEnvelopeSchema.parse(value);
}
