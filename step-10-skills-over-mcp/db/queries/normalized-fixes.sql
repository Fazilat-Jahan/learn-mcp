-- The same three situations against the normalized tables (after 0004).
-- Run with: npm run db:sql -- db/queries/normalized-fixes.sql
-- Rolled back at the end, like anomalies.sql.

BEGIN;

--! 1. One customer, one city: the city is stored once
SELECT name, email, city FROM customers
WHERE org_id = 'org_demo_stockroom' AND email = 'ayesha@ayesha-store.example';

-- A move is now ONE row to change, and every order sees it.
UPDATE customers SET city = 'Rawalpindi'
WHERE org_id = 'org_demo_stockroom' AND email = 'ayesha@ayesha-store.example';

--! 1b. Every one of her orders now shows the new city
SELECT c.city, count(*) AS orders
FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
WHERE o.org_id = 'org_demo_stockroom' AND c.email = 'ayesha@ayesha-store.example'
GROUP BY c.city;

-- 2. A product nobody has bought yet is just a row in products.
INSERT INTO products (org_id, category_id, name, list_price)
SELECT 'org_demo_stockroom', category_id, 'Green Tea 250g', 650.00
FROM categories WHERE org_id = 'org_demo_stockroom' AND name = 'Beverages';

--! 2. The new product exists without any sale
SELECT p.name, c.name AS category, p.list_price,
       (SELECT count(*) FROM order_items i WHERE i.org_id = p.org_id AND i.product_id = p.product_id) AS times_sold
FROM products p JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE p.org_id = 'org_demo_stockroom' AND p.name = 'Green Tea 250g';

-- 3. Archive Clifton Corner Shop's orders: their lines go with them (ON DELETE CASCADE)...
DELETE FROM orders
WHERE org_id = 'org_demo_stockroom'
  AND customer_id = (SELECT customer_id FROM customers WHERE org_id = 'org_demo_stockroom' AND email = 'corner@cliftoncorner.example');

--! 3. ...but the customer is still known
SELECT name, email, city,
       (SELECT count(*) FROM orders o WHERE o.org_id = c.org_id AND o.customer_id = c.customer_id) AS orders_left
FROM customers c
WHERE org_id = 'org_demo_stockroom' AND email = 'corner@cliftoncorner.example';

ROLLBACK;
