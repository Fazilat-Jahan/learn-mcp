-- The three anomalies of the flat spreadsheet (staging.flat_sales).
-- Run with: npm run db:sql -- db/queries/anomalies.sql
-- Everything runs inside one transaction that is rolled back at the end, so
-- the data is left exactly as it was.

BEGIN;

-- A scratch table for results that only exist while this transaction runs.
CREATE TEMP TABLE demo_result (anomaly text, what_happened text) ON COMMIT DROP;

--! 1. UPDATE ANOMALY: one customer, two cities, because the city is typed on every row
SELECT customer_email,
       customer_city,
       count(*)        AS rows,
       min(order_date) AS first_row,
       max(order_date) AS last_row
FROM staging.flat_sales
WHERE org_id = 'org_demo_stockroom' AND customer_email = 'ayesha@ayesha-store.example'
GROUP BY customer_email, customer_city
ORDER BY first_row;

-- Fixing it "the spreadsheet way": someone corrects the row they are looking at.
UPDATE staging.flat_sales
SET customer_city = 'Islamabad'
WHERE row_no = (
  SELECT min(row_no) FROM staging.flat_sales
  WHERE org_id = 'org_demo_stockroom' AND customer_email = 'ayesha@ayesha-store.example' AND customer_city = 'Lahore'
);

--! 1b. After correcting ONE row, the other Lahore rows still disagree
SELECT customer_city, count(*) AS rows
FROM staging.flat_sales
WHERE org_id = 'org_demo_stockroom' AND customer_email = 'ayesha@ayesha-store.example'
GROUP BY customer_city
ORDER BY customer_city;

--! 1c. The same problem with names: one email, two spellings
SELECT customer_email, customer_name, count(*) AS rows
FROM staging.flat_sales
WHERE org_id = 'org_demo_stockroom' AND customer_email = 'buying@khanbros.example'
GROUP BY customer_email, customer_name
ORDER BY rows DESC;

-- 2. INSERT ANOMALY: Stockroom's customer starts stocking Green Tea, but nobody
-- has bought it yet. A row needs an order, a date and a customer, so the
-- product can't be recorded without inventing a fake sale. The DO block
-- catches the error and writes it down, so the rest of this file still runs.
DO $$
BEGIN
  INSERT INTO staging.flat_sales (org_id, product_name, category, unit_price)
  VALUES ('org_demo_stockroom', 'Green Tea 250g', 'Beverages', '650.00');
  INSERT INTO demo_result VALUES ('insert', 'accepted (unexpected)');
EXCEPTION WHEN not_null_violation THEN
  INSERT INTO demo_result VALUES ('insert', SQLERRM);
END $$;

--! 2. INSERT ANOMALY: a product with no sale can't be added
SELECT * FROM demo_result WHERE anomaly = 'insert';

--! 3. DELETE ANOMALY (before): what the sheet knows about Clifton Corner Shop
SELECT count(*) AS rows, min(customer_name) AS name, min(customer_city) AS city
FROM staging.flat_sales
WHERE org_id = 'org_demo_stockroom' AND customer_email = 'corner@cliftoncorner.example';

-- Their orders are archived (removed from the sales sheet)...
DELETE FROM staging.flat_sales
WHERE org_id = 'org_demo_stockroom' AND customer_email = 'corner@cliftoncorner.example';

--! 3b. DELETE ANOMALY (after): deleting their orders also deleted the customer's name and city
SELECT count(*) AS rows, min(customer_name) AS name, min(customer_city) AS city
FROM staging.flat_sales
WHERE org_id = 'org_demo_stockroom' AND customer_email = 'corner@cliftoncorner.example';

ROLLBACK;
