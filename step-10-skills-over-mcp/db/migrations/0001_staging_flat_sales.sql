-- 0001: the flat spreadsheet, loaded exactly as Stockroom's demo company sent it.
--
-- One row per order line, and every row repeats the customer's name, email and
-- city and the product's name, category and price. A few rows cram several
-- products into one cell ("White Sugar 1kg; Black Tea 900g"), the way people
-- type into a spreadsheet. Nothing here is designed: this is the "before"
-- picture that migrations 0002 to 0004 normalize, and compare_designs still
-- queries it so the model can show what normalization fixed.
--
-- Every row is owned by a company (org_id), even in staging, so no tool can
-- read one company's spreadsheet while answering for another.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  -- A row number, only so a row can be pointed at. The spreadsheet itself has
  -- no real key: the same order_ref appears on several rows.
  row_no         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id         text NOT NULL,
  order_ref      text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  -- These four are text because a cell may hold a list: "A; B" with the
  -- matching "Cat A; Cat B", "1850.00; 165.00" and "2; 6".
  product_name   text NOT NULL,
  category       text NOT NULL,
  unit_price     text NOT NULL,
  quantity       text NOT NULL
);

COMMENT ON TABLE staging.flat_sales IS
  'The original sales spreadsheet, one row per order line, with customer and product details repeated on every row. Kept to compare with the normalized tables.';

-- A year of sales (1 Dec 2025 to 29 Nov 2026) for the demo company, generated
-- with plain arithmetic instead of random(), so every branch and every test
-- run gets exactly the same rows.
INSERT INTO staging.flat_sales
  (org_id, order_ref, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
WITH customer_list (c, name, email, city) AS (
  VALUES
    (0,  'Al-Madina Mart',           'orders@almadina-mart.example',   'Karachi'),
    (1,  'Khan Brothers Wholesale',  'buying@khanbros.example',        'Peshawar'),
    (2,  'Ayesha General Store',     'ayesha@ayesha-store.example',    'Lahore'),
    (3,  'Green Valley Grocers',     'hello@greenvalley.example',      'Islamabad'),
    (4,  'Sea Breeze Supermarket',   'purchasing@seabreeze.example',   'Karachi'),
    (5,  'Punjab Kiryana',           'orders@punjabkiryana.example',   'Faisalabad'),
    (6,  'Quetta Dry Fruits & More', 'info@quettadryfruits.example',   'Quetta'),
    (7,  'Multan Cash & Carry',      'supply@multancc.example',        'Multan'),
    (8,  'Hyderabad Fresh',          'orders@hyderabadfresh.example',  'Hyderabad'),
    (9,  'Sialkot Family Store',     'shop@sialkotfamily.example',     'Sialkot'),
    (10, 'Rawal Mini Mart',          'rawal@rawalmart.example',        'Rawalpindi'),
    (11, 'Clifton Corner Shop',      'corner@cliftoncorner.example',   'Karachi')
),
product_list (p, name, category, base_price) AS (
  VALUES
    (0, 'Basmati Rice 5kg',       'Rice & Grains',      1850.00),
    (1, 'Chakki Atta 10kg',       'Rice & Grains',      1450.00),
    (2, 'Cooking Oil 5L',         'Oils & Ghee',        2350.00),
    (3, 'Banaspati Ghee 1kg',     'Oils & Ghee',         590.00),
    (4, 'White Sugar 1kg',        'Sugar & Sweeteners',  165.00),
    (5, 'Black Tea 900g',         'Beverages',          1390.00),
    (6, 'Masoor Daal 1kg',        'Pulses',              420.00),
    (7, 'Chana Daal 1kg',         'Pulses',              310.00),
    (8, 'Red Chilli Powder 200g', 'Spices',              260.00),
    (9, 'Laundry Detergent 1kg',  'Household',           480.00)
),
numbered_orders AS (
  SELECT
    i,
    'SO-' || (10000 + i) AS order_ref,
    date '2025-12-01' + ((i - 1) * 365 / 360) AS order_date,
    (i * 7 + i / 13) % 12 AS raw_customer,
    1 + i % 3 AS line_count
  FROM generate_series(1, 360) AS i
),
sales_orders AS (
  SELECT
    o.*,
    -- Clifton Corner Shop stops ordering in mid-August: an inactive customer.
    CASE WHEN o.raw_customer = 11 AND o.order_date > date '2026-08-15' THEN 0 ELSE o.raw_customer END AS c
  FROM numbered_orders AS o
),
sales_lines AS (
  SELECT
    o.i,
    o.order_ref,
    o.order_date,
    o.line_count,
    l,
    -- The same customer typed two ways: a classic spreadsheet inconsistency.
    CASE WHEN cu.c = 1 AND o.i % 4 = 0 THEN 'Khan Bros.' ELSE cu.name END AS customer_name,
    cu.email AS customer_email,
    -- Ayesha General Store moved to Islamabad in June. Rows typed after the
    -- move say Islamabad; the older rows still say Lahore.
    CASE WHEN cu.c = 2 AND o.order_date >= date '2026-06-01' THEN 'Islamabad' ELSE cu.city END AS customer_city,
    pr.name AS product_name,
    pr.category,
    -- Two price changes during the year: oil up in July, sugar down in March.
    CASE
      WHEN pr.p = 2 AND o.order_date >= date '2026-07-01' THEN 2550.00
      WHEN pr.p = 4 AND o.order_date >= date '2026-03-01' THEN 155.00
      ELSE pr.base_price
    END AS unit_price,
    1 + (o.i * 5 + l * 7) % 12 AS quantity
  FROM sales_orders AS o
  CROSS JOIN LATERAL generate_series(0, o.line_count - 1) AS l
  JOIN customer_list AS cu ON cu.c = o.c
  -- Offsets 0, 3 and 6 never collide modulo 10, so an order never lists the
  -- same product twice.
  JOIN product_list AS pr ON pr.p = (o.i * 7 + l * 3) % 10
)
-- Most orders: one spreadsheet row per order line.
SELECT 'org_demo_stockroom', order_ref, order_date, customer_name, customer_email, customer_city,
       product_name, category, unit_price::text, quantity::text
FROM sales_lines
WHERE i % 40 <> 0 OR line_count = 1
UNION ALL
-- Every 40th order with several lines: all its products typed into ONE row.
SELECT 'org_demo_stockroom', order_ref, order_date, customer_name, customer_email, customer_city,
       string_agg(product_name, '; ' ORDER BY l),
       string_agg(category, '; ' ORDER BY l),
       string_agg(unit_price::text, '; ' ORDER BY l),
       string_agg(quantity::text, '; ' ORDER BY l)
FROM sales_lines
WHERE i % 40 = 0 AND line_count > 1
GROUP BY order_ref, order_date, customer_name, customer_email, customer_city
ORDER BY 2, 7;
