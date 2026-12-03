import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const inputSchema = z.object({
  timezone: z
    .string()
    .min(1, "timezone must not be empty")
    .max(64, "timezone must be at most 64 characters")
    // Only the characters IANA names use, e.g. "Asia/Karachi" or "America/Argentina/Buenos_Aires".
    .regex(/^[A-Za-z0-9_+\-/]+$/, "timezone must be an IANA name such as 'Asia/Karachi'")
    .optional()
    .describe(
      "An IANA time zone name such as 'Asia/Karachi', 'Europe/London' or 'America/New_York'. Leave it out to get the time in UTC.",
    ),
});

const outputSchema = z.object({
  timezone: z.string().describe("The IANA time zone the local time is shown in."),
  local: z.string().describe("The current date and time in that zone, written out for people."),
  utcOffset: z.string().describe("The zone's current offset from UTC, for example 'GMT+05:00'."),
  utc: z.string().describe("The same instant as an ISO 8601 UTC timestamp."),
});

export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Get the current date and time, in UTC or in a given IANA time zone. Use this whenever the user asks what time or date it is, here or somewhere else; convert a city or country to its IANA zone first (for example Lahore → 'Asia/Karachi').",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const requested = timezone ?? "UTC";
      const now = new Date();

      let formatter: Intl.DateTimeFormat;
      try {
        formatter = new Intl.DateTimeFormat("en-US", {
          timeZone: requested,
          dateStyle: "full",
          timeStyle: "long",
        });
      } catch {
        // Intl throws a RangeError for unknown zones. Return a recoverable tool
        // error that tells the model how to fix the call, instead of throwing.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown IANA time zone '${requested}'. Use a name like 'Asia/Karachi', 'Europe/London' or 'America/New_York', or leave timezone out for UTC.`,
            },
          ],
        };
      }

      // resolvedOptions gives the canonical spelling, e.g. "asia/karachi" → "Asia/Karachi".
      const zone = formatter.resolvedOptions().timeZone;
      const local = formatter.format(now);
      const utcOffset =
        new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
          .formatToParts(now)
          .find((part) => part.type === "timeZoneName")?.value ?? "GMT";
      const utc = now.toISOString();

      return {
        content: [{ type: "text", text: `It is ${local} in ${zone} (${utcOffset}).` }],
        structuredContent: { timezone: zone, local, utcOffset, utc },
      };
    },
  );
}
