-- 0004: Third normal form (3NF): the tables the MCP tools read.
--
-- Rule: 2NF, and no non-key column depends on another NON-key column (no
-- transitive dependency). staging.orders_2nf breaks it:
--   order_ref -> customer_email -> customer_name, customer_city
-- The customer's name and city are facts about the CUSTOMER, reached through
-- the email, so they repeat on every order and can disagree (Ayesha General
-- Store is "Lahore" on old orders and "Islamabad" on new ones).
--
-- staging.products_2nf (product_name -> category) has no transitive
-- dependency, so it is already in 3NF. We still give categories their own
-- table, keyed like everything else, so a category is one fact stored once:
-- it can exist before its first product, and renaming it is one UPDATE.
--
-- Every table is owned by a company. The company is part of every primary key
-- and every foreign key (book lesson 19.7), so a row can only ever point at a
-- row of its own company: the database itself refuses a cross-company link.

CREATE TABLE customers (
  org_id      text NOT NULL CHECK (org_id <> ''),
  -- A surrogate key: an email can change, the ID never does.
  customer_id integer GENERATED ALWAYS AS IDENTITY,
  name        text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 200),
  email       text NOT NULL CHECK (email ~ '^[^@\s]+@[^@\s]+$' AND email = lower(email)),
  city        text NOT NULL CHECK (length(trim(city)) BETWEEN 1 AND 100),
  PRIMARY KEY (org_id, customer_id),
  -- One customer per email within a company; two companies may share a customer.
  UNIQUE (org_id, email)
);

CREATE TABLE categories (
  org_id      text NOT NULL CHECK (org_id <> ''),
  category_id integer GENERATED ALWAYS AS IDENTITY,
  name        text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 100),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE products (
  org_id      text NOT NULL CHECK (org_id <> ''),
  product_id  integer GENERATED ALWAYS AS IDENTITY,
  category_id integer NOT NULL,
  name        text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 200),
  -- Today's price. What a customer actually paid lives on order_items.
  list_price  numeric(10, 2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id      text NOT NULL CHECK (org_id <> ''),
  order_id    integer GENERATED ALWAYS AS IDENTITY,
  -- The human-facing order number from the spreadsheet, still unique per company.
  order_ref   text NOT NULL CHECK (length(order_ref) BETWEEN 1 AND 40),
  customer_id integer NOT NULL,
  ordered_on  date NOT NULL,
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_ref),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id     text NOT NULL CHECK (org_id <> ''),
  order_id   integer NOT NULL,
  product_id integer NOT NULL,
  quantity   integer NOT NULL CHECK (quantity > 0),
  -- A COPY of the price on purpose: the price the customer paid on the day.
  -- products.list_price changes (oil went up in July); last year's invoices
  -- must not change with it.
  unit_price numeric(10, 2) NOT NULL CHECK (unit_price >= 0),
  -- One line per product per order: buying more means a bigger quantity.
  PRIMARY KEY (org_id, order_id, product_id),
  -- Deleting an order deletes its lines (a line means nothing without it);
  -- a product that has been sold can't be deleted at all.
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Postgres indexes primary keys and UNIQUE columns automatically, but not
-- foreign keys. These cover the joins and date filters the tools run.
CREATE INDEX products_category_idx ON products (org_id, category_id);
CREATE INDEX orders_customer_idx ON orders (org_id, customer_id);
CREATE INDEX orders_ordered_on_idx ON orders (org_id, ordered_on);
CREATE INDEX order_items_product_idx ON order_items (org_id, product_id);

-- Descriptions stored in the database itself; describe_schema reads them.
COMMENT ON TABLE customers IS 'The businesses a company sells to: one row per customer, with its current city.';
COMMENT ON TABLE categories IS 'Product categories, such as Pulses or Beverages.';
COMMENT ON TABLE products IS 'What a company sells, with its category and current list price.';
COMMENT ON TABLE orders IS 'One row per sales order: who ordered and when.';
COMMENT ON TABLE order_items IS 'The lines of each order: which product, how many, and the unit price actually charged.';
COMMENT ON COLUMN customers.city IS 'The customer''s current city. Earlier orders do not keep a city of their own.';
COMMENT ON COLUMN products.list_price IS 'Today''s price. Past sales keep their own price in order_items.unit_price.';
COMMENT ON COLUMN orders.order_ref IS 'The order number people use, such as SO-10042.';
COMMENT ON COLUMN order_items.unit_price IS 'The price charged on this order, copied on purpose so later price changes never rewrite history.';

-- Load the 2NF data into the final tables. Each INSERT finds the new IDs by the
-- natural keys (email, category name, product name, order number).

-- One customer per email. The name is the spelling used most often ("Khan
-- Brothers Wholesale", not the occasional "Khan Bros."); the city is the one
-- on the customer's most recent order, because a city changes when a business
-- moves.
INSERT INTO customers (org_id, name, email, city)
SELECT
  org_id,
  mode() WITHIN GROUP (ORDER BY customer_name),
  customer_email,
  (array_agg(customer_city ORDER BY order_date DESC, order_ref DESC))[1]
FROM staging.orders_2nf
GROUP BY org_id, customer_email
ORDER BY org_id, customer_email;

INSERT INTO categories (org_id, name)
SELECT DISTINCT org_id, category
FROM staging.products_2nf
ORDER BY org_id, category;

-- The list price is the price on the product's most recent sale.
INSERT INTO products (org_id, category_id, name, list_price)
SELECT
  p.org_id,
  c.category_id,
  p.product_name,
  (
    SELECT l.unit_price
    FROM staging.order_lines_2nf AS l
    JOIN staging.orders_2nf AS o ON o.org_id = l.org_id AND o.order_ref = l.order_ref
    WHERE l.org_id = p.org_id AND l.product_name = p.product_name
    ORDER BY o.order_date DESC, o.order_ref DESC
    LIMIT 1
  )
FROM staging.products_2nf AS p
JOIN categories AS c ON c.org_id = p.org_id AND c.name = p.category
ORDER BY p.org_id, p.product_name;

INSERT INTO orders (org_id, order_ref, customer_id, ordered_on)
SELECT o.org_id, o.order_ref, cu.customer_id, o.order_date
FROM staging.orders_2nf AS o
JOIN customers AS cu ON cu.org_id = o.org_id AND cu.email = o.customer_email
ORDER BY o.org_id, o.order_ref;

INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT l.org_id, o.order_id, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf AS l
JOIN orders AS o ON o.org_id = l.org_id AND o.order_ref = l.order_ref
JOIN products AS p ON p.org_id = l.org_id AND p.name = l.product_name;
