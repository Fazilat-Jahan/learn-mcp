-- 0003: Second normal form (2NF).
--
-- Rule: 1NF, and every non-key column depends on the WHOLE key, not on part of
-- it. The key of staging.sales_1nf is (org_id, order_ref, product_name), but:
--   - order_date, customer_name, customer_email and customer_city depend only
--     on (org_id, order_ref): they are facts about the ORDER;
--   - category depends only on (org_id, product_name): a fact about the PRODUCT.
-- Only quantity and unit_price need the whole key (this product on this order;
-- the price changed during the year, so it is NOT a fact about the product).
--
-- Fix: move each partial dependency into a table keyed by the part it
-- depends on.

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_ref      text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_ref)
);

-- DISTINCT keeps one row per order. If two lines of the same order disagreed
-- about its date or customer, DISTINCT would return two rows for that order,
-- the primary key would reject the second, and the migration would stop: the
-- data would be telling us our dependency is wrong.
INSERT INTO staging.orders_2nf (org_id, order_ref, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT org_id, order_ref, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf;

CREATE TABLE staging.products_2nf (
  org_id       text NOT NULL,
  product_name text NOT NULL,
  category     text NOT NULL,
  PRIMARY KEY (org_id, product_name)
);

INSERT INTO staging.products_2nf (org_id, product_name, category)
SELECT DISTINCT org_id, product_name, category
FROM staging.sales_1nf;

CREATE TABLE staging.order_lines_2nf (
  org_id       text NOT NULL,
  order_ref    text NOT NULL,
  product_name text NOT NULL,
  quantity     integer NOT NULL,
  unit_price   numeric(10, 2) NOT NULL,
  PRIMARY KEY (org_id, order_ref, product_name),
  -- The company is part of each foreign key, so a line can only point at an
  -- order and a product of its own company.
  FOREIGN KEY (org_id, order_ref) REFERENCES staging.orders_2nf (org_id, order_ref),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

INSERT INTO staging.order_lines_2nf (org_id, order_ref, product_name, quantity, unit_price)
SELECT org_id, order_ref, product_name, quantity, unit_price
FROM staging.sales_1nf;
