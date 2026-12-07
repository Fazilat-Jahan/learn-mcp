-- 0005: a function that copies the demo company's sales into another company.
--
-- The sample data belongs to a made-up company, 'org_demo_stockroom'. A real
-- signed-in user is in their own company (a Better Auth organization ID), so
-- they see nothing until the data is copied there. The seed script
-- (npm run db:seed) and the tests both call this one function, so they copy
-- exactly the same way.
--
-- It is safe to run twice: a company that already has customers is skipped.
-- It runs inside the caller's transaction, so a failure part-way copies nothing.

CREATE FUNCTION copy_demo_company(target_org text) RETURNS integer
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

  -- The spreadsheet too, so compare_designs works for the company.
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

  -- New IDs are generated for the target company, so every reference is
  -- re-found by its natural key (category name, email, order number, product name).
  INSERT INTO products (org_id, category_id, name, list_price)
  SELECT target_org, tc.category_id, p.name, p.list_price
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

COMMENT ON FUNCTION copy_demo_company(text) IS
  'Copies the demo company''s sample sales into the given company. Skips a company that already has customers.';
