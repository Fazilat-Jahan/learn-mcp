import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Database, TenantContext } from "../db/client";
import { tenantKey } from "../tenant";
import { adminOnly, databaseError } from "./shared";

// Each company's own settings (book lesson 19.11): stored in Neon, in the
// company's own database (the tenant router decides which), under row-level
// security, and cached in Workers KV under org:<orgId>:settings. Neon is the
// source of truth; the cache only saves a database round trip, and an update
// deletes it so the next read comes from Neon.

const CURRENCIES = ["PKR", "USD", "EUR", "GBP", "AED", "SAR"] as const;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
// Five minutes: settings change rarely, and an update clears the entry anyway.
// (Another region may still serve its old copy for up to a minute: KV is
// eventually consistent. Settings aren't security decisions; roles are never cached.)
const CACHE_TTL_SECONDS = 300;

const settingsSchema = z.object({
  currency: z.enum(CURRENCIES).describe("The company's currency, as an ISO 4217 code."),
  fiscalYearStartMonth: z.number().int().min(1).max(12).describe("The month the fiscal year starts: 1 = January ... 12 = December."),
  salesThreshold: z.number().min(0).describe("Orders whose total is at or above this amount (in the company's currency) count as large sales."),
  updatedAt: z.string().describe("When the settings last changed, ISO 8601 UTC."),
});
type Settings = z.infer<typeof settingsSchema>;

const readOutputSchema = z.object({
  configured: z.boolean().describe("False if no admin has set the company's settings yet."),
  settings: settingsSchema.nullable().describe("The settings, or null when not configured yet."),
});

interface SettingsRow {
  currency: (typeof CURRENCIES)[number];
  fiscal_year_start_month: number;
  sales_threshold: string | number;
  updated_at: string;
}

const SELECT_SQL = `
  SELECT currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold,
         to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
  FROM company_settings WHERE org_id = $1`;

function toSettings(row: SettingsRow): Settings {
  return {
    currency: row.currency,
    fiscalYearStartMonth: row.fiscal_year_start_month,
    salesThreshold: Number(row.sales_threshold),
    updatedAt: row.updated_at,
  };
}

function describe(settings: Settings): string {
  return `currency ${settings.currency}, fiscal year starts in ${MONTHS[settings.fiscalYearStartMonth - 1]}, large-sale threshold ${settings.salesThreshold.toLocaleString("en-US")} ${settings.currency} (last changed ${settings.updatedAt})`;
}

const NOT_CONFIGURED =
  "Your company hasn't set its settings yet (currency, fiscal year start, large-sale threshold). A company admin can set them with update_company_settings. Don't assume defaults.";

export function registerCompanySettings(server: McpServer, db: Database, cache: KVNamespace, ctx: TenantContext): void {
  const cacheKey = tenantKey(ctx, "settings");

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Read your company's settings: its currency, the month its fiscal year starts, and the order total at or above which a sale counts as large. Use it before reporting money amounts or fiscal-year figures. Any member may read them.",
      inputSchema: z.strictObject({}),
      outputSchema: readOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => {
      // The cache key starts with this company, so a cached entry can only
      // ever be this company's.
      let settings = await cache.get<Settings>(cacheKey, "json").catch(() => null);
      if (settings === null) {
        let rows: SettingsRow[];
        try {
          rows = await db.forTenant(ctx, (query) => query<SettingsRow>(SELECT_SQL, [ctx.orgId]));
        } catch (error) {
          return databaseError("read your company's settings", error);
        }
        if (rows[0] === undefined) {
          return { content: [{ type: "text", text: NOT_CONFIGURED }], structuredContent: { configured: false, settings: null } };
        }
        settings = toSettings(rows[0]);
        await cache.put(cacheKey, JSON.stringify(settings), { expirationTtl: CACHE_TTL_SECONDS }).catch(() => {});
      }
      return {
        content: [{ type: "text", text: `Your company's settings: ${describe(settings)}.` }],
        structuredContent: { configured: true, settings },
      };
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change your company's settings: currency, fiscal year start month, and the large-sale threshold. Only company admins may use it; for a member it returns a permission error, so don't retry. Give only the fields to change; the first time, all three are required. Confirm the new values with the user before calling.",
      inputSchema: z.strictObject({
        currency: z.enum(CURRENCIES).optional().describe("New currency (ISO 4217): PKR, USD, EUR, GBP, AED or SAR."),
        fiscal_year_start_month: z.number().int().min(1).max(12).optional().describe("New fiscal year start month, 1 = January ... 12 = December."),
        sales_threshold: z
          .number()
          .min(0)
          .max(1_000_000_000)
          .multipleOf(0.01)
          .optional()
          .describe("New large-sale threshold, in the company's currency, with at most two decimals."),
      }),
      outputSchema: z.object({ settings: settingsSchema }),
      // Changes stored values, but loses nothing an admin can't set back, and
      // the same call twice leaves the same result.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      const refused = adminOnly(ctx, "change the company's settings");
      if (refused !== null) return refused;
      if (args.currency === undefined && args.fiscal_year_start_month === undefined && args.sales_threshold === undefined) {
        return { isError: true, content: [{ type: "text", text: "Nothing to change: give at least one of currency, fiscal_year_start_month or sales_threshold." }] };
      }

      let result: SettingsRow | "incomplete";
      try {
        result = await db.forTenant(
          ctx,
          async (query) => {
            const [existing] = await query<SettingsRow>(`${SELECT_SQL} FOR UPDATE`, [ctx.orgId]);
            const currency = args.currency ?? existing?.currency;
            const month = args.fiscal_year_start_month ?? existing?.fiscal_year_start_month;
            const threshold = args.sales_threshold ?? (existing === undefined ? undefined : Number(existing.sales_threshold));
            if (currency === undefined || month === undefined || threshold === undefined) return "incomplete" as const;
            const [row] = await query<SettingsRow>(
              `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (org_id) DO UPDATE
                 SET currency = excluded.currency, fiscal_year_start_month = excluded.fiscal_year_start_month,
                     sales_threshold = excluded.sales_threshold, updated_by = excluded.updated_by, updated_at = now()
               RETURNING currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold,
                         to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at`,
              [ctx.orgId, currency, month, threshold, ctx.userId],
            );
            return row!;
          },
          { readOnly: false },
        );
      } catch (error) {
        return databaseError("update your company's settings", error, { writes: true });
      }
      if (result === "incomplete") {
        return {
          isError: true,
          content: [{ type: "text", text: "Your company has no settings yet, so the first update must give all three: currency, fiscal_year_start_month and sales_threshold. Nothing was saved." }],
        };
      }

      // After the commit, so a failed update never empties a good cache. If
      // the delete itself fails, the stale entry expires within five minutes.
      await cache.delete(cacheKey).catch(() => {});
      const settings = toSettings(result);
      return {
        content: [{ type: "text", text: `Saved. Your company's settings are now: ${describe(settings)}.` }],
        structuredContent: { settings },
      };
    },
  );
}
