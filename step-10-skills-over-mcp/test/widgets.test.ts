import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { beforeAll, describe, expect, it } from "vitest";
import {
  createOrderOutput,
  type ListOrdersOutput,
  listOrdersOutput,
  type OrderFormOutput,
  orderFormOutput,
  type SalesSummaryOutput,
  salesSummaryOutput,
} from "../src/schemas/sales";
import { WIDGETS } from "../src/widgets";
import { checkDraft, estimate, initialDraft } from "../widgets/order-form/form";
import { describeFilters, nextPageArgs, sortOrders } from "../widgets/orders-table/orders";
import { columnPath, labelEvery, regroupArgs, showLabel } from "../widgets/sales-chart/chart";
import { formatGroupKey, niceScale } from "../widgets/shared/format";
import { connect } from "./auth-flow";
import { seedCompany } from "./db";
import { asUser, callTool, type Fetcher, rpc } from "./mcp-client";

// The MCP Apps wiring (step 9): what a host sees before it draws a widget.
// A host shows a widget when (1) the tool's _meta.ui.resourceUri names a
// ui:// resource, (2) that resource reads as text/html;profile=mcp-app, and
// (3) the page is one self-contained file (the iframe blocks everything else).
// The widgets themselves are tested in a real host (see NOTES.md); here we
// check the server side of the contract and the widgets' pure logic.

interface ListedResource {
  uri: string;
  name: string;
  mimeType?: string;
  _meta?: { ui?: { prefersBorder?: boolean; csp?: Record<string, unknown> } };
}
interface ReadResource {
  contents: { uri: string; mimeType?: string; text?: string; _meta?: { ui?: { csp?: Record<string, unknown> } } }[];
}
interface ToolWithMeta {
  name: string;
  description?: string;
  _meta?: { ui?: { resourceUri?: string; visibility?: string[] } };
}

// Which tool shows which widget. Every other tool has no widget.
const TOOL_WIDGETS: Record<string, string> = {
  list_orders: WIDGETS["orders-table"].uri,
  get_sales_summary: WIDGETS["sales-chart"].uri,
  open_order_form: WIDGETS["order-form"].uri,
};

let n = 9000;

describe("widget resources", () => {
  let resources: ListedResource[];
  beforeAll(async () => {
    resources = (await rpc<{ resources: ListedResource[] }>(n++, "resources/list")).result!.resources;
  }, 60_000);

  it("lists one ui:// resource per widget, with the MCP Apps MIME type and an explicit border", () => {
    const uis = resources.filter((r) => r.uri.startsWith("ui://"));
    expect(uis.map((r) => r.uri).sort()).toEqual(Object.values(WIDGETS).map((w) => w.uri).sort());
    for (const r of uis) {
      expect(r.mimeType, r.uri).toBe(RESOURCE_MIME_TYPE);
      expect(r._meta?.ui?.prefersBorder, r.uri).toBe(true);
    }
  });

  for (const widget of Object.values(WIDGETS)) {
    it(`serves ${widget.uri} as one self-contained HTML page that loads nothing from the network`, async () => {
      const read = await rpc<ReadResource>(n++, "resources/read", { uri: widget.uri }, widget.uri);
      expect(read.error, JSON.stringify(read.error)).toBeUndefined();
      const [content] = read.result!.contents;
      expect(content?.uri).toBe(widget.uri);
      expect(content?.mimeType).toBe(RESOURCE_MIME_TYPE);
      const html = content?.text ?? "";
      expect(html).toMatch(/^<!doctype html>/i);
      expect(html).toContain('<div id="root">');
      expect(html).not.toMatch(/<script[^>]*\ssrc=/i);
      expect(html).not.toMatch(/(src|href)=["']?https?:\/\//i);
      expect(html.length).toBeLessThan(600_000);
      // An empty CSP: no connect, resource or frame domains, so the host's
      // block-everything default applies.
      expect(content?._meta?.ui?.csp).toEqual({});
    });
  }

  it("answers an unknown ui:// URI with an error, not another widget", async () => {
    const read = await rpc<ReadResource>(n++, "resources/read", { uri: "ui://stockroom/nope.html" }, "ui://stockroom/nope.html");
    expect(read.result).toBeUndefined();
    expect(read.error).toBeDefined();
  });
});

describe("tools linked to widgets", () => {
  let tools: Map<string, ToolWithMeta>;
  beforeAll(async () => {
    const listed = (await rpc<{ tools: ToolWithMeta[] }>(n++, "tools/list")).result!.tools;
    tools = new Map(listed.map((t) => [t.name, t]));
  }, 60_000);

  it("names each widget in its tool's _meta.ui.resourceUri, and no other tool has one", () => {
    for (const [name, tool] of tools) {
      expect(tool._meta?.ui?.resourceUri, name).toBe(TOOL_WIDGETS[name]);
    }
  });

  it("says in each description which screen the tool shows, and when to use the other screens instead", () => {
    // The model picks a widget only through these descriptions (book lesson
    // 17.2), so each names its screen and points to the others.
    const description = (name: string) => tools.get(name)?.description ?? "";
    expect(description("list_orders")).toMatch(/orders table/);
    expect(description("list_orders")).toMatch(/get_sales_summary, which shows a chart/);
    expect(description("get_sales_summary")).toMatch(/bar chart/);
    expect(description("get_sales_summary")).toMatch(/list_orders, which shows a table/);
    expect(description("open_order_form")).toMatch(/order form/);
    expect(description("create_order")).toMatch(/Prefer open_order_form/);
    // Step 10: it still points to the chart, and says when text is enough
    // (the monthly-sales-review skill uses it for rankings beside one chart).
    expect(description("answer_business_question")).toMatch(/use get_sales_summary when the user wants a chart/);
  });

  it("keeps every widget tool visible to the model (no app-only tools)", () => {
    for (const name of Object.keys(TOOL_WIDGETS)) {
      expect(tools.get(name)?._meta?.ui?.visibility ?? ["model", "app"], name).toContain("model");
    }
  });
});

describe("what the OrdersTable receives from list_orders", () => {
  let as: Fetcher;
  beforeAll(async () => {
    const who = await connect(`widget-orders-${crypto.randomUUID().slice(0, 6)}@example.com`);
    await seedCompany(who.orgId);
    as = asUser(who.token);
  }, 120_000);

  it("is structured data the widget's own schema accepts, plus a text answer for hosts without widgets", async () => {
    const response = await callTool(n++, "list_orders", { limit: 5 }, as);
    const result = response.result!;
    expect(result.isError).toBeFalsy();
    expect(listOrdersOutput.safeParse(result.structuredContent).success).toBe(true);
    expect(result.content[0]?.text).toMatch(/^360 orders match/);
  });

  it("stays small at the largest page: well under the hosts' result limits", async () => {
    const response = await callTool(n++, "list_orders", { limit: 50 }, as);
    const bytes = JSON.stringify(response.result).length;
    // Claude truncates tool results at roughly 150,000 characters; a full
    // page with its text answer is a few kilobytes.
    expect(bytes).toBeLessThan(30_000);
  });

  it("pages with the cursor and the SAME filters the widget's Load more sends", async () => {
    const first = (await callTool<ListOrdersOutput>(n++, "list_orders", { limit: 20, product: "Basmati" }, as)).result!.structuredContent!;
    expect(first.nextCursor).not.toBeNull();
    const args = nextPageArgs(first, first.nextCursor!);
    expect(args).toEqual({ cursor: first.nextCursor, limit: 20, product: "Basmati" });
    const second = await callTool(n++, "list_orders", args, as);
    expect(second.result?.isError).toBeFalsy();
  });
});

describe("OrdersTable logic", () => {
  const rows = [
    { order_ref: "SO-1", ordered_on: "2026-01-02", customer: "Beta", city: "Lahore", lines: 2, units: 5, total: 300 },
    { order_ref: "SO-2", ordered_on: "2026-01-03", customer: "alpha", city: "Karachi", lines: 1, units: 9, total: 1200 },
    { order_ref: "SO-3", ordered_on: "2026-01-01", customer: "Gamma", city: "Multan", lines: 3, units: 1, total: 50 },
  ];

  it("sends only the filters on screen and the cursor: never a company or user ID", () => {
    expect(nextPageArgs({ filters: { from: "2026-01-01", to: null, customer: null, product: null } }, "abc")).toEqual({
      cursor: "abc",
      limit: 20,
      from: "2026-01-01",
    });
  });

  it("sorts numbers as numbers and text case-insensitively, without changing the input", () => {
    expect(sortOrders(rows, "total", "descending").map((r) => r.order_ref)).toEqual(["SO-2", "SO-1", "SO-3"]);
    expect(sortOrders(rows, "customer", "ascending").map((r) => r.customer)).toEqual(["alpha", "Beta", "Gamma"]);
    expect(rows[0]?.order_ref).toBe("SO-1");
  });

  it("describes the filters in words for the caption", () => {
    expect(describeFilters({ from: null, to: null, customer: null, product: null })).toBe("all dates");
    expect(describeFilters({ from: "2026-01-01", to: null, customer: "Al", product: null })).toBe("2026-01-01 to today, customer contains “Al”");
  });
});

describe("what the SalesChart and OrderForm receive, and what the form sends back", () => {
  let as: Fetcher;
  beforeAll(async () => {
    const who = await connect(`widget-form-${crypto.randomUUID().slice(0, 6)}@example.com`);
    await seedCompany(who.orgId);
    as = asUser(who.token);
  }, 120_000);

  it("get_sales_summary: data the chart's schema accepts, and the chart's regroup call works for the same period", async () => {
    const first = (await callTool<SalesSummaryOutput>(n++, "get_sales_summary", { group_by: "month", from: "2026-01-01", to: "2026-06-30" }, as)).result!;
    expect(salesSummaryOutput.safeParse(first.structuredContent).success).toBe(true);
    const args = regroupArgs(first.structuredContent!, "product");
    expect(args).toEqual({ group_by: "product", limit: 10, from: "2026-01-01", to: "2026-06-30" });
    const regrouped = (await callTool<SalesSummaryOutput>(n++, "get_sales_summary", args, as)).result!;
    expect(regrouped.isError).toBeFalsy();
    expect(regrouped.structuredContent?.totals).toEqual(first.structuredContent?.totals);
  });

  it("open_order_form: the company's own customers and products, read-only, with a text answer too", async () => {
    const result = (await callTool<OrderFormOutput>(n++, "open_order_form", {}, as)).result!;
    expect(result.isError).toBeFalsy();
    const form = orderFormOutput.parse(result.structuredContent);
    expect(form.customers).toHaveLength(12);
    expect(form.products).toHaveLength(10);
    expect(form.truncated).toBe(false);
    expect(form.maxLines).toBe(20);
    expect(form.today).toBe(new Date().toISOString().slice(0, 10));
    expect(result.content[0]?.text).toMatch(/^Opened the order form: 12 customers and 10 products/);
    expect(JSON.stringify(result).length).toBeLessThan(30_000);
  });

  it("open_order_form: refuses arguments it doesn't know, like a company ID", async () => {
    const response = await callTool(n++, "open_order_form", { org_id: "org_someone_else" }, as);
    expect(response.result?.isError).toBe(true);
  });

  it("the form's checked draft is exactly what create_order accepts, and the order is created once", async () => {
    const form = (await callTool<OrderFormOutput>(n++, "open_order_form", { customer_email: "ORDERS@almadina-mart.example", lines: [{ product: "basmati rice 5kg", quantity: 2 }] }, as))
      .result!.structuredContent!;
    const { draft, unmatched } = initialDraft(form);
    expect(unmatched).toEqual([]);
    expect(draft.customerEmail).toBe("orders@almadina-mart.example");
    expect(draft.lines).toEqual([{ product: "Basmati Rice 5kg", quantity: "2" }]);

    const checked = checkDraft(draft, form);
    if (!checked.ok) throw new Error(checked.errors.join(" "));
    const created = (await callTool(n++, "create_order", checked.input, as)).result!;
    expect(created.isError, created.content[0]?.text).toBeFalsy();
    const order = createOrderOutput.parse(created.structuredContent);
    // The review step's estimate uses the same list prices the server copies.
    expect(order.total).toBe(estimate(draft, form.products).total);
  });
});

describe("SalesChart logic", () => {
  it("regroups with the same period and never a company ID", () => {
    expect(regroupArgs({ period: { from: null, to: null } }, "month")).toEqual({ group_by: "month", limit: 12 });
  });

  it("picks a nice scale at or above the largest value", () => {
    expect(niceScale(4_190_840)).toEqual({ top: 5_000_000, ticks: [0, 1_000_000, 2_000_000, 3_000_000, 4_000_000, 5_000_000] });
    expect(niceScale(0)).toEqual({ top: 1, ticks: [0, 1] });
    expect(niceScale(37).top).toBeGreaterThanOrEqual(37);
  });

  it("draws columns with a rounded top and a square baseline, even when very short", () => {
    expect(columnPath(10, 20, 50, 150)).toBe("M10,150 V54 Q10,50 14,50 H26 Q30,50 30,54 V150 Z");
    expect(columnPath(0, 20, 149, 150)).toContain("V150"); // radius shrinks to fit
  });

  it("thins month labels so they never collide, always keeping the latest month", () => {
    expect(labelEvery(12, 60)).toBe(1);
    const every = labelEvery(36, 14);
    expect(every).toBeGreaterThan(1);
    expect(showLabel(35, 36, every)).toBe(true);
    expect(formatGroupKey("2026-11")).toBe("Nov 2026");
    expect(formatGroupKey("Basmati Rice 5kg")).toBe("Basmati Rice 5kg");
  });
});

describe("OrderForm logic", () => {
  const form: OrderFormOutput = {
    customers: [{ name: "Al-Madina Mart", email: "orders@almadina-mart.example", city: "Lahore" }],
    products: [
      { name: "Basmati Rice 5kg", list_price: 2400 },
      { name: "Chana Daal 1kg", list_price: 420.5 },
    ],
    truncated: false,
    today: "2026-12-09",
    maxLines: 20,
    prefill: {},
  };

  it("leaves out (and reports) prefilled names the company doesn't have, instead of guessing", () => {
    const { draft, unmatched } = initialDraft({
      ...form,
      prefill: { customer_email: "secret-buyer@company-b.example", lines: [{ product: "Gold bars", quantity: 1 }, { product: "chana daal 1kg", quantity: 3 }] },
    });
    expect(draft.customerEmail).toBe("");
    expect(draft.lines).toEqual([{ product: "Chana Daal 1kg", quantity: "3" }]);
    expect(unmatched).toEqual(["customer secret-buyer@company-b.example", "product Gold bars"]);
  });

  it("explains what's missing in plain words before anything is sent", () => {
    const checked = checkDraft({ customerEmail: "", orderedOn: "2027-01-01", lines: [{ product: "", quantity: "1" }] }, form);
    expect(checked).toEqual({
      ok: false,
      errors: ["Choose a customer.", "The order date can't be in the future.", "Add at least one product.", "Choose a product on every line, or remove the empty line."],
    });
  });

  it("uses create_order's own rules for quantities", () => {
    const checked = checkDraft({ customerEmail: "orders@almadina-mart.example", orderedOn: "", lines: [{ product: "Basmati Rice 5kg", quantity: "2.5" }] }, form);
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.errors).toEqual(["Line 1: quantity must be a whole number from 1 to 10000."]);
  });

  it("builds create_order's arguments, with no date for today and no company ID", () => {
    const checked = checkDraft({ customerEmail: "orders@almadina-mart.example", orderedOn: "", lines: [{ product: "Chana Daal 1kg", quantity: "4" }] }, form);
    expect(checked).toEqual({ ok: true, input: { customer_email: "orders@almadina-mart.example", lines: [{ product: "Chana Daal 1kg", quantity: 4 }] } });
    expect(estimate({ customerEmail: "", orderedOn: "", lines: [{ product: "Chana Daal 1kg", quantity: "4" }] }, form.products).total).toBe(1682);
  });
});
