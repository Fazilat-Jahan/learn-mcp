-- 0010: search by meaning with pgvector (book lessons 19.13 to 19.16).
--
-- Each company's sales policies, split into one passage per numbered rule,
-- each stored with its document and line so every answer can cite it, and
-- each with an embedding: 1,024 numbers from @cf/baai/bge-m3 on Workers AI.
-- Products get a one-sentence description and an embedding of it, so they can
-- be found by meaning too ("something for making roti").
--
-- Everything stays in this database, under the SAME forced row-level security
-- as every business table (0007): no separate vector database, so no second
-- copy of a company's data and no second place to enforce tenancy. The same
-- file runs on every tenant database (npm run db:migrate:all), so a
-- dedicated-tier company's passages live only in its own database.

-- pgvector. On Neon the extension's functions belong to Neon's own admin role,
-- are not SECURITY DEFINER, and are executable by every role, so the
-- connector can use the vector type and the <=> operator with no extra grant.
CREATE EXTENSION IF NOT EXISTS vector;

-- One row per policy document per company. document_id is a short, stable
-- name ("discounts") that citations use; a new version of a document replaces
-- the old one (add_policy_document and npm run embed), so version counts how
-- many times it has been loaded.
CREATE TABLE policy_documents (
  org_id      text NOT NULL CHECK (org_id <> ''),
  document_id text NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  title       text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
  version     integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  -- Who loaded this version: a user ID from the verified token, or
  -- 'npm run embed' for the script run by the builder.
  updated_by  text NOT NULL CHECK (updated_by <> ''),
  PRIMARY KEY (org_id, document_id)
);

-- One row per rule. The company leads every key, so a passage can only ever
-- belong to a document of the same company.
CREATE TABLE policy_passages (
  org_id          text NOT NULL CHECK (org_id <> ''),
  document_id     text NOT NULL,
  -- The line in the document where the rule is written (1 = the title line),
  -- so a person can open the document and find it.
  line            integer NOT NULL CHECK (line >= 1),
  content         text NOT NULL CHECK (length(trim(content)) BETWEEN 1 AND 2000),
  -- vector(1024) must match the model: bge-m3 makes 1,024 numbers. A vector of
  -- any other length is refused here, as well as by embed() in the Worker.
  embedding       vector(1024) NOT NULL,
  -- Which model made the embedding. A question is only ever compared with
  -- passages embedded by the SAME model: numbers from two models don't mean
  -- the same thing, so comparing them would return confident nonsense.
  embedding_model text NOT NULL CHECK (embedding_model <> ''),
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Products: a plain sentence about what each one is for, and its embedding.
-- Both may be NULL: a product added later has no description until someone
-- writes one, and no embedding until npm run embed runs; find_products skips
-- products without one.
ALTER TABLE products ADD COLUMN description text CHECK (length(trim(description)) BETWEEN 1 AND 500);
ALTER TABLE products ADD COLUMN description_embedding vector(1024);
ALTER TABLE products ADD COLUMN description_model text;
ALTER TABLE products ADD CONSTRAINT products_embedding_has_model
  CHECK ((description_embedding IS NULL) = (description_model IS NULL));

-- One sentence per sample product, for every company that has it (the owner
-- runs migrations and, on Neon, bypasses row-level security, so this reaches
-- the demo company and every copy of it).
UPDATE products SET description = v.description
FROM (VALUES
  ('Basmati Rice 5kg',       'Long-grain aged basmati rice in a 5 kg bag, for biryani, pulao and everyday steamed rice.'),
  ('Chakki Atta 10kg',       'Stone-ground whole wheat flour in a 10 kg bag, for making roti, chapati and paratha.'),
  ('Cooking Oil 5L',         'Refined vegetable cooking oil in a 5 litre bottle, for frying and everyday cooking.'),
  ('Banaspati Ghee 1kg',     'Hydrogenated vegetable ghee in a 1 kg tin, for frying, sweets and rich curries.'),
  ('White Sugar 1kg',        'Refined white sugar in a 1 kg pack, for sweetening tea, baking and desserts.'),
  ('Black Tea 900g',         'Strong black tea leaves in a 900 g pack, for brewing doodh patti and everyday chai.'),
  ('Masoor Daal 1kg',        'Split red lentils in a 1 kg pack that cook quickly into a soft daal or soup.'),
  ('Chana Daal 1kg',         'Split yellow chickpea lentils in a 1 kg pack, for thick daal and savoury snacks.'),
  ('Red Chilli Powder 200g', 'Ground hot red chilli in a 200 g pack, to add heat and colour to curries.'),
  ('Laundry Detergent 1kg',  'Washing powder in a 1 kg pack, for cleaning clothes by hand or in a washing machine.')
) AS v (name, description)
WHERE products.name = v.name;

-- New companies get their sample data from copy_demo_company (0005); it now
-- copies the description, and the embedding with the model that made it (the
-- same text by the same model gives the same numbers, so there is no need to
-- embed it again). CREATE OR REPLACE keeps the function's owner and its
-- privileges, so the connector still can't execute it (0007).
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

  INSERT INTO products (org_id, category_id, name, list_price, description, description_embedding, description_model)
  SELECT target_org, tc.category_id, p.name, p.list_price, p.description, p.description_embedding, p.description_model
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

-- Row-level security: forced, one policy for all commands and all roles,
-- with the same company rule in USING and WITH CHECK, exactly as in 0007.
-- A search that forgets its org_id filter, or runs with no company set, sees
-- no other company's passage.
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_documents FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_passages FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector's rights, and no more: read both tables for search; replace a
-- document (add_policy_document) by updating its row, deleting its old
-- passages and inserting the new ones. Documents are never deleted by a tool,
-- so no DELETE on them. No TRUNCATE for anyone (row-level security doesn't
-- apply to it). products already has SELECT, INSERT, UPDATE, DELETE (0006).
GRANT SELECT, INSERT, UPDATE ON policy_documents TO stockroom_connector;
GRANT SELECT, INSERT, DELETE ON policy_passages TO stockroom_connector;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM PUBLIC, CURRENT_USER, stockroom_connector;
