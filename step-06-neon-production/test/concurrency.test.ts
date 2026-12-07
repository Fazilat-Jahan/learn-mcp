import { beforeAll, describe, expect, it } from "vitest";
import { createServer } from "../src/server";
import { defaultUser } from "./auth-flow";
import { seedCompany } from "./db";
import { TEST_IDENTITY } from "./fixtures";
import { callTool } from "./mcp-client";

describe("sales tools under concurrent load", () => {
  // Signing up and seeding can take over a minute when the test branch's
  // compute is waking from suspend, so allow two, like tenancy.test.ts.
  beforeAll(async () => {
    await seedCompany((await defaultUser()).orgId);
  }, 120_000);

  it("answers 10 overlapping questions, each on its own connection, with the same total", async () => {
    // Fire all 10 at once, so the requests overlap inside the same Worker isolate.
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        callTool<{ rows: { revenue: number }[] }>(i + 1, "answer_business_question", { question: "average_order_value" }),
      ),
    );
    responses.forEach((response, i) => {
      expect(response.id).toBe(i + 1);
      expect(response.result?.isError).toBeFalsy();
      expect(response.result?.structuredContent?.rows[0]?.revenue).toBe(4_190_840);
    });
  }, 60_000);
});

describe("createServer", () => {
  // The factory captures the signed-in user, and a shared server
  // would leak one user's identity into another's calls. This guard fails the
  // moment someone hoists the McpServer into module scope.
  it("builds a new McpServer on every call", () => {
    const options = { identity: TEST_IDENTITY };
    expect(createServer(options)).not.toBe(createServer(options));
  });
});
