// The SQL for search by meaning, shared by the tools (inside forTenant) and the
// owner's npm run embed script (inside its own transaction with the company
// set), so both write and read passages exactly the same way. Imports
// nothing, so Node.js can load it too.
//
// Every statement filters by org_id ($1) AS WELL AS running under row-level
// security, so a missing company setting or a role that bypasses the policies
// (the owner) still can't mix companies (book lesson 19.8). Vectors travel as
// parameters in pgvector's text form ('[0.1,...]') cast with ::vector, never
// pasted into the SQL.

// The nearest passages to a question, for one company and one model.
//   $1 company  $2 question embedding  $3 model  $4 how many
// The inner query ORDERs BY the distance itself (<=>, cosine distance,
// smaller = closer) with a LIMIT, on policy_passages alone: the only shape an
// HNSW index can serve (0012). Ordering by the computed similarity, or sorting
// after the join with policy_documents, could never use the index: EXPLAIN
// showed the joined version falling back to a full sort even with sequential
// scans switched off. The titles are joined only for the three winners.
export const SEARCH_POLICY_SQL = `
  SELECT p.document_id, d.title, p.line, p.content, (1 - p.distance)::float8 AS similarity
  FROM (
    SELECT document_id, line, content, embedding <=> $2::vector AS distance
    FROM policy_passages
    WHERE org_id = $1 AND embedding_model = $3
    ORDER BY embedding <=> $2::vector
    LIMIT $4
  ) AS p
  JOIN policy_documents AS d ON d.org_id = $1 AND d.document_id = p.document_id
  ORDER BY p.distance`;

// How many of the company's passages there are, and how many were embedded by
// the current model. Run only when a search finds nothing, to tell "no
// policies loaded" and "policies embedded by another model" apart from "the
// policies don't cover this".  $1 company  $2 model
export const PASSAGE_COUNTS_SQL = `
  SELECT count(*)::int AS total, (count(*) FILTER (WHERE embedding_model = $2))::int AS current
  FROM policy_passages
  WHERE org_id = $1`;

// Products by meaning AND by words, merged (book lesson 19.14).
//
// By meaning: the products whose description embeddings are nearest the query
// and at or above the threshold. By words: products whose code is named in the
// query ("SR-1003"), or whose name contains every word of the query ("basmati
// rice"). Embeddings miss exact strings like codes (measured: the right
// product ranked 10th, 4th and 9th for three code questions), and words miss
// needs ("something for making roti"), so each list covers the other's gap.
//
// The two lists are merged by reciprocal rank fusion: each product scores
// 1 / (60 + its place) in each list it appears in, and the scores are added,
// so a product near the top of either list ranks high, and one in both ranks
// highest. 60 is the usual constant; it keeps one first place from swamping
// everything else. No score from one list is compared with the other's.
//   $1 company  $2 query embedding  $3 model  $4 threshold  $5 how many
//   $6 product codes named in the query (upper case)  $7 the query text
export const FIND_PRODUCTS_SQL = `
  WITH nearest AS (
    SELECT product_id, (1 - (description_embedding <=> $2::vector))::float8 AS similarity,
           row_number() OVER (ORDER BY description_embedding <=> $2::vector) AS place
    FROM products
    WHERE org_id = $1 AND description_model = $3
    ORDER BY description_embedding <=> $2::vector
    LIMIT $5
  ),
  by_meaning AS (
    SELECT product_id, place FROM nearest WHERE similarity >= $4
  ),
  by_words AS (
    SELECT product_id,
           row_number() OVER (ORDER BY sku = ANY($6::text[]) DESC,
                              ts_rank(to_tsvector('simple', name), plainto_tsquery('simple', $7)) DESC,
                              product_id) AS place
    FROM products
    WHERE org_id = $1
      AND (sku = ANY($6::text[]) OR to_tsvector('simple', name) @@ plainto_tsquery('simple', $7))
    LIMIT $5
  )
  SELECT p.sku, p.name, c.name AS category, p.list_price::float8 AS list_price, p.description,
         n.similarity,
         ARRAY_REMOVE(ARRAY[CASE WHEN w.place IS NOT NULL THEN 'words' END,
                            CASE WHEN m.place IS NOT NULL THEN 'meaning' END], NULL) AS matched_by,
         (coalesce(1.0 / (60 + w.place), 0) + coalesce(1.0 / (60 + m.place), 0))::float8 AS score
  FROM (SELECT product_id FROM by_meaning UNION SELECT product_id FROM by_words) AS hit
  JOIN products AS p ON p.org_id = $1 AND p.product_id = hit.product_id
  JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
  LEFT JOIN by_meaning AS m ON m.product_id = hit.product_id
  LEFT JOIN by_words AS w ON w.product_id = hit.product_id
  LEFT JOIN nearest AS n ON n.product_id = hit.product_id
  ORDER BY score DESC, p.name
  LIMIT $5`;

// Product codes named in a query: "how much is sr-1003?" -> ["SR-1003"].
export function productCodesIn(text: string): string[] {
  return [...new Set(text.toUpperCase().match(/\b[A-Z]{2,5}-[0-9]{2,6}\b/g) ?? [])];
}

// Replacing a document is three statements in ONE transaction, so a search
// never sees half of the old version and half of the new one, and a failure
// leaves the old version in place.
//
// 1. Create the document, or bump its version.  $1 company $2 document $3 title $4 who
export const UPSERT_DOCUMENT_SQL = `
  INSERT INTO policy_documents (org_id, document_id, title, updated_by)
  VALUES ($1, $2, $3, $4)
  ON CONFLICT (org_id, document_id) DO UPDATE
    SET title = EXCLUDED.title, version = policy_documents.version + 1,
        updated_at = now(), updated_by = EXCLUDED.updated_by
  RETURNING version`;

// 2. Remove the old version's passages.  $1 company $2 document
export const DELETE_PASSAGES_SQL = `
  DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2`;

// 3. Insert the new passages in one statement, from three parallel arrays.
//   $1 company $2 document $3 model $4 lines $5 contents $6 embeddings (text form)
export const INSERT_PASSAGES_SQL = `
  INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
  SELECT $1, $2, x.line, x.content, x.embedding::vector, $3
  FROM unnest($4::int[], $5::text[], $6::text[]) AS x (line, content, embedding)`;

// Products that have a description but no embedding from this model yet.
//   $1 company  $2 model
export const PRODUCTS_TO_EMBED_SQL = `
  SELECT product_id, name, description
  FROM products
  WHERE org_id = $1 AND description IS NOT NULL AND description_model IS DISTINCT FROM $2
  ORDER BY product_id`;

//   $1 company $2 product $3 embedding (text form) $4 model
export const SET_PRODUCT_EMBEDDING_SQL = `
  UPDATE products SET description_embedding = $3::vector, description_model = $4
  WHERE org_id = $1 AND product_id = $2`;

// What a product's embedding is made from: its name and its description.
export function productText(name: string, description: string): string {
  return `${name}: ${description}`;
}
