-- 0002: First normal form (1NF).
--
-- Rule: every cell holds ONE value, and every row can be told apart by a key.
-- staging.flat_sales breaks it in product_name, category, unit_price and
-- quantity, where some cells hold a list ("White Sugar 1kg; Black Tea 900g").
-- Those values can't be summed, filtered or joined without string surgery.
--
-- Fix: split each list into one row per product. The key of the result is
-- (org_id, order_ref, product_name): one row per product per order per company.

CREATE TABLE staging.sales_1nf (
  org_id         text NOT NULL,
  order_ref      text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  product_name   text NOT NULL,
  category       text NOT NULL,
  -- Real types now that each cell holds one value.
  unit_price     numeric(10, 2) NOT NULL,
  quantity       integer NOT NULL,
  PRIMARY KEY (org_id, order_ref, product_name)
);

-- unnest() with several arrays walks them side by side: the 1st product with
-- the 1st category, price and quantity, and so on. If a row's lists had
-- different lengths, unnest would fill the gaps with NULL, the NOT NULL
-- constraints above would reject it, and the whole migration would roll back
-- instead of loading a half-matched row.
INSERT INTO staging.sales_1nf
  (org_id, order_ref, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
SELECT
  f.org_id, f.order_ref, f.order_date, f.customer_name, f.customer_email, f.customer_city,
  trim(cell.product_name),
  trim(cell.category),
  trim(cell.unit_price)::numeric(10, 2),
  trim(cell.quantity)::integer
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ';'),
  string_to_array(f.category, ';'),
  string_to_array(f.unit_price, ';'),
  string_to_array(f.quantity, ';')
) AS cell (product_name, category, unit_price, quantity);
