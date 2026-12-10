-- 0011: product codes, for search by words beside search by meaning
-- (book lesson 19.14).
--
-- Customers and staff often ask by code ("how much is SR-1003?"). An
-- embedding captures meaning, not exact strings: measured on 2026-12-09 with
-- bge-m3, the right product for three code questions ranked 10th, 4th and 9th
-- by meaning alone, and even with the code in the embedded text two of the
-- three scored below the product threshold. An exact match on the code finds
-- all three, so find_products now searches by words too and merges both lists.

-- A Stockroom code per product: two to five capital letters, a hyphen and two
-- to six digits. Unique within a company (the company leads the key), and
-- optional, because a company's own products may not have one yet.
ALTER TABLE products ADD COLUMN sku text CHECK (sku ~ '^[A-Z]{2,5}-[0-9]{2,6}$');
ALTER TABLE products ADD CONSTRAINT products_org_sku_key UNIQUE (org_id, sku);

-- The sample products' codes, for every company that has them (the owner
-- bypasses row-level security on Neon, as in 0010).
UPDATE products SET sku = v.sku
FROM (VALUES
  ('Basmati Rice 5kg',       'SR-1001'),
  ('Chakki Atta 10kg',       'SR-1002'),
  ('Cooking Oil 5L',         'SR-1003'),
  ('Banaspati Ghee 1kg',     'SR-1004'),
  ('White Sugar 1kg',        'SR-1005'),
  ('Black Tea 900g',         'SR-1006'),
  ('Masoor Daal 1kg',        'SR-1007'),
  ('Chana Daal 1kg',         'SR-1008'),
  ('Red Chilli Powder 200g', 'SR-1009'),
  ('Laundry Detergent 1kg',  'SR-1010')
) AS v (name, sku)
WHERE products.name = v.name;

-- Search by words over product names: a GIN index on the same expression
-- find_products uses, so a name search stays fast as the catalogue grows.
-- 'simple' (no stemming, no stop words) because names and codes are not prose.
CREATE INDEX products_name_words ON products USING gin (to_tsvector('simple', name));

-- copy_demo_company copies the code too. CREATE OR REPLACE keeps the
-- function's owner and privileges (the connector still can't execute it).
CREATE OR REPLACE FUNCTION copy_demo_company(target_org text) RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  demo constant text := 'org_demo_stockroom';
  copied_orders integer;
BEGIN
  IF target_org IS NULL OR trim(target_org) = '' OR target_org = demo THEN
    RAISE EXCEPTION 'copy_demo_company needs a real company ID, not %', coalesce(target_org, 'NULL');
  END IF;
  IF EXISTS (SELECT 1 FROM customers WHERE org_id = target_org) THEN
    RETURN 0;
  END IF;

  INSERT INTO staging.flat_sales
    (org_id, order_ref, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
  SELECT target_org, order_ref, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity
  FROM staging.flat_sales
  WHERE org_id = demo
  ORDER BY row_no;

  INSERT INTO categories (org_id, name)
  SELECT target_org, name FROM categories WHERE org_id = demo ORDER BY category_id;

  INSERT INTO customers (org_id, name, email, city)
  SELECT target_org, name, email, city FROM customers WHERE org_id = demo ORDER BY customer_id;

  INSERT INTO products (org_id, category_id, name, sku, list_price, description, description_embedding, description_model)
  SELECT target_org, tc.category_id, p.name, p.sku, p.list_price, p.description, p.description_embedding, p.description_model
  FROM products AS p
  JOIN categories AS dc ON dc.org_id = p.org_id AND dc.category_id = p.category_id
  JOIN categories AS tc ON tc.org_id = target_org AND tc.name = dc.name
  WHERE p.org_id = demo
  ORDER BY p.product_id;

  INSERT INTO orders (org_id, order_ref, customer_id, ordered_on)
  SELECT target_org, o.order_ref, tcu.customer_id, o.ordered_on
  FROM orders AS o
  JOIN customers AS dcu ON dcu.org_id = o.org_id AND dcu.customer_id = o.customer_id
  JOIN customers AS tcu ON tcu.org_id = target_org AND tcu.email = dcu.email
  WHERE o.org_id = demo
  ORDER BY o.order_id;
  GET DIAGNOSTICS copied_orders = ROW_COUNT;

  INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT target_org, tor.order_id, tp.product_id, i.quantity, i.unit_price
  FROM order_items AS i
  JOIN orders AS dor ON dor.org_id = i.org_id AND dor.order_id = i.order_id
  JOIN orders AS tor ON tor.org_id = target_org AND tor.order_ref = dor.order_ref
  JOIN products AS dp ON dp.org_id = i.org_id AND dp.product_id = i.product_id
  JOIN products AS tp ON tp.org_id = target_org AND tp.name = dp.name
  WHERE i.org_id = demo;

  RETURN copied_orders;
END;
$$;
