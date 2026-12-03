import { beforeAll, describe, expect, it } from "vitest";
import { callTool } from "./mcp-client";

interface TimeResult {
  timezone: string;
  local: string;
  utcOffset: string;
  utc: string;
}

function callGetTime(id: number, args: Record<string, unknown>) {
  return callTool<TimeResult>(id, "get_time", args);
}

describe("get_time", () => {
  // Same cold-start warm-up as the greet tests: the first call loads the validator.
  beforeAll(async () => {
    await callGetTime(0, {});
  }, 60_000);

  it("gives UTC when no time zone is passed", async () => {
    const response = await callGetTime(1, {});
    const result = response.result?.structuredContent;
    expect(response.result?.isError).toBeFalsy();
    expect(result?.timezone).toBe("UTC");
    // The utc field must be a real ISO timestamp for the current moment.
    expect(Math.abs(Date.parse(result?.utc ?? "") - Date.now())).toBeLessThan(60_000);
  });

  it("returns the canonical zone name and its offset", async () => {
    // Lower case on purpose: Intl accepts it and resolvedOptions fixes the spelling.
    const response = await callGetTime(2, { timezone: "asia/karachi" });
    const result = response.result?.structuredContent;
    expect(result?.timezone).toBe("Asia/Karachi");
    expect(result?.utcOffset).toBe("GMT+05:00"); // Pakistan has no daylight saving time.
    expect(response.result?.content[0]?.text).toContain("Asia/Karachi");
  });

  it("returns a recoverable tool error for an unknown zone", async () => {
    const response = await callGetTime(3, { timezone: "Mars/Olympus_Mons" });
    // A tool error the model can read and fix, not a protocol error.
    expect(response.error).toBeUndefined();
    expect(response.result?.isError).toBe(true);
    expect(response.result?.content[0]?.text).toContain("Unknown IANA time zone");
  });

  it("rejects input that can't be a zone name before the tool runs", async () => {
    const response = await callGetTime(4, { timezone: "Asia/Karachi; DROP TABLE" });
    // The Zod schema refuses it, so the tool code never sees it.
    expect(response.result?.structuredContent).toBeUndefined();
    expect(response.error ?? response.result?.isError).toBeTruthy();
  });
});
