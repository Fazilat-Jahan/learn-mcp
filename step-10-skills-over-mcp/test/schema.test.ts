import { describe, expect, it } from "vitest";
import { attempt, DEMO_ORG, inRolledBackTransaction, withTestDb } from "./db";

// The schema itself, checked against a real Postgres built from the
// migrations: a mock could never tell us a constraint is missing.

describe("migrations", () => {
  it("records every migration once, in order", async () => {
    const names = await withTestDb(async (c) => (await c.query<{ name: string }>("SELECT name FROM schema_migrations ORDER BY name")).rows.map((r) => r.name));
    expect(names).toEqual([
      "0001_staging_flat_sales.sql",
      "0002_first_normal_form.sql",
      "0003_second_normal_form.sql",
      "0004_third_normal_form.sql",
      "0005_copy_demo_company.sql",
      "0006_connector_role.sql",
      "0007_row_level_security.sql",
      "0008_tenants.sql",
      "0009_company_settings.sql",
      "0010_policy_passages.sql",
      "0011_product_codes.sql",
      "0012_vector_indexes.sql",
      "0013_company_playbooks.sql",
    ]);
  });

  it("starts from a messy spreadsheet: lists in cells, one customer with two cities", async () => {
    const row = await withTestDb(async (c) =>
      (
        await c.query<{ rows: number; multi: number; ayesha_cities: number }>(
          `SELECT count(*)::int AS rows,
                  count(*) FILTER (WHERE product_name LIKE '%;%')::int AS multi,
                  (SELECT count(DISTINCT customer_city)::int FROM staging.flat_sales
                    WHERE org_id = $1 AND customer_email = 'ayesha@ayesha-store.example') AS ayesha_cities
           FROM staging.flat_sales WHERE org_id = $1`,
          [DEMO_ORG],
        )
      ).rows[0],
    );
    expect(row).toEqual({ rows: 711, multi: 6, ayesha_cities: 2 });
  });

  it("loads the demo company into the five normalized tables", async () => {
    const counts = await withTestDb(async (c) =>
      (
        await c.query(
          `SELECT (SELECT count(*)::int FROM customers WHERE org_id = $1) AS customers,
                  (SELECT count(*)::int FROM categories WHERE org_id = $1) AS categories,
                  (SELECT count(*)::int FROM products WHERE org_id = $1) AS products,
                  (SELECT count(*)::int FROM orders WHERE org_id = $1) AS orders,
                  (SELECT count(*)::int FROM order_items WHERE org_id = $1) AS order_items`,
          [DEMO_ORG],
        )
      ).rows[0],
    );
    expect(counts).toEqual({ customers: 12, categories: 7, products: 10, orders: 360, order_items: 720 });
  });

  it("loses no sale: the normalized revenue equals the spreadsheet's, list cells included", async () => {
    const totals = await withTestDb(async (c) =>
      (
        await c.query<{ normalized: string; spreadsheet: string }>(
          `SELECT (SELECT sum(quantity * unit_price) FROM order_items WHERE org_id = $1)::text AS normalized,
                  (SELECT sum(trim(q)::int * trim(p)::numeric)
                     FROM staging.flat_sales AS f,
                          unnest(string_to_array(f.quantity, ';'), string_to_array(f.unit_price, ';')) AS cell(q, p)
                    WHERE f.org_id = $1)::text AS spreadsheet`,
          [DEMO_ORG],
        )
      ).rows[0],
    );
    expect(totals?.normalized).toBe("4190840.00");
    expect(totals?.spreadsheet).toBe(totals?.normalized);
  });

  it("keeps one fact once: the latest city, the most common spelling of a name", async () => {
    const rows = await withTestDb(async (c) =>
      (
        await c.query<{ email: string; name: string; city: string }>(
          "SELECT email, name, city FROM customers WHERE org_id = $1 AND email IN ('ayesha@ayesha-store.example', 'buying@khanbros.example') ORDER BY email",
          [DEMO_ORG],
        )
      ).rows,
    );
    expect(rows).toEqual([
      { email: "ayesha@ayesha-store.example", name: "Ayesha General Store", city: "Islamabad" },
      { email: "buying@khanbros.example", name: "Khan Brothers Wholesale", city: "Peshawar" },
    ]);
  });

  it("keeps the price paid on each sale, separate from today's list price", async () => {
    const prices = await withTestDb(async (c) =>
      (
        await c.query<{ paid: string[]; list_price: string }>(
          `SELECT array_agg(DISTINCT i.unit_price::text ORDER BY i.unit_price::text) AS paid, p.list_price::text AS list_price
           FROM order_items AS i JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
           WHERE i.org_id = $1 AND p.name = 'Cooking Oil 5L'
           GROUP BY p.list_price`,
          [DEMO_ORG],
        )
      ).rows[0],
    );
    expect(prices).toEqual({ paid: ["2350.00", "2550.00"], list_price: "2550.00" });
  });
});

describe("constraints", () => {
  it("rejects bad rows with the right constraint", async () => {
    await inRolledBackTransaction(async (c) => {
      const customer = (await c.query<{ customer_id: number }>("SELECT customer_id FROM customers WHERE org_id = $1 LIMIT 1", [DEMO_ORG])).rows[0]!;
      const order = (await c.query<{ order_id: number }>("SELECT order_id FROM orders WHERE org_id = $1 LIMIT 1", [DEMO_ORG])).rows[0]!;
      const product = (await c.query<{ product_id: number }>(
        `SELECT product_id FROM products WHERE org_id = $1 AND product_id NOT IN
           (SELECT product_id FROM order_items WHERE org_id = $1 AND order_id = $2) LIMIT 1`,
        [DEMO_ORG, order.order_id],
      )).rows[0]!;
      const item = "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4, $5)";

      // CHECK: a line needs at least one unit, and a price can't be negative.
      expect(await attempt(c, item, [DEMO_ORG, order.order_id, product.product_id, 0, 100])).toBe("23514");
      expect(await attempt(c, item, [DEMO_ORG, order.order_id, product.product_id, 1, -5])).toBe("23514");
      // CHECK: emails are stored lower-case and look like emails.
      expect(await attempt(c, "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'X', 'Shout@Example.COM', 'Lahore')", [DEMO_ORG])).toBe("23514");
      // NOT NULL: every customer has a name.
      expect(await attempt(c, "INSERT INTO customers (org_id, name, email, city) VALUES ($1, NULL, 'x@y.example', 'Lahore')", [DEMO_ORG])).toBe("23502");
      // UNIQUE (org_id, email): one customer per email within a company...
      expect(await attempt(c, "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Copy', 'ayesha@ayesha-store.example', 'Lahore')", [DEMO_ORG])).toBe("23505");
      // ...but another company may have a customer with the same email.
      expect(await attempt(c, "INSERT INTO customers (org_id, name, email, city) VALUES ('org_other', 'Ayesha', 'ayesha@ayesha-store.example', 'Lahore')")).toBe("ok");
      // FOREIGN KEY: an order must belong to an existing customer of the same company.
      expect(await attempt(c, "INSERT INTO orders (org_id, order_ref, customer_id, ordered_on) VALUES ('org_other', 'SO-1', $1, '2026-12-01')", [customer.customer_id])).toBe("23503");
      // The good row goes in, so the failures above were the constraints, not the SQL.
      expect(await attempt(c, item, [DEMO_ORG, order.order_id, product.product_id, 2, 100])).toBe("ok");
    });
  });

  it("refuses to link a row to another company's row, because org_id is in every foreign key", async () => {
    await inRolledBackTransaction(async (c) => {
      await c.query("SELECT copy_demo_company('org_intruder')");
      const intruderOrder = (await c.query<{ order_id: number }>("SELECT order_id FROM orders WHERE org_id = 'org_intruder' LIMIT 1")).rows[0]!;
      const demoProduct = (await c.query<{ product_id: number }>("SELECT product_id FROM products WHERE org_id = $1 LIMIT 1", [DEMO_ORG])).rows[0]!;
      // The demo company's product ID exists, but not for org_intruder.
      expect(
        await attempt(c, "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ('org_intruder', $1, $2, 1, 1)", [
          intruderOrder.order_id,
          demoProduct.product_id,
        ]),
      ).toBe("23503");
    });
  });
});

describe("copy_demo_company", () => {
  it("copies the demo sales into a company once, and skips it the second time", async () => {
    await inRolledBackTransaction(async (c) => {
      const first = await c.query<{ copied: number }>("SELECT copy_demo_company('org_new_customer') AS copied");
      const second = await c.query<{ copied: number }>("SELECT copy_demo_company('org_new_customer') AS copied");
      expect(first.rows[0]?.copied).toBe(360);
      expect(second.rows[0]?.copied).toBe(0);
      const revenue = await c.query<{ total: string }>("SELECT sum(quantity * unit_price)::text AS total FROM order_items WHERE org_id = 'org_new_customer'");
      expect(revenue.rows[0]?.total).toBe("4190840.00");
    });
  });

  it("refuses an empty company or the demo company itself", async () => {
    await inRolledBackTransaction(async (c) => {
      expect(await attempt(c, "SELECT copy_demo_company('')")).toBe("P0001");
      expect(await attempt(c, "SELECT copy_demo_company($1)", [DEMO_ORG])).toBe("P0001");
    });
  });
});
