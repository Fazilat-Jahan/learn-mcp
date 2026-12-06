import { Client } from "pg";

// The only file that imports the Postgres driver. Tools get a Database and
// never see a connection, so swapping the driver, adding Hyperdrive (step 6)
// or giving tests a broken database touches nothing else.

// Runs one parameterized SQL statement and returns its rows. Values always go
// in `params` ($1, $2, ...), never into the SQL text, so no value can change
// what the statement does.
export type QueryFn = <Row extends object>(sql: string, params?: readonly unknown[]) => Promise<Row[]>;

export interface Database {
  // Runs `work` inside a READ ONLY transaction. Every tool in this step only
  // reads, and Postgres itself refuses any write in such a transaction, so
  // even a mistake in a query can't change the data.
  readOnly<T>(work: (query: QueryFn) => Promise<T>): Promise<T>;
}

// A new connection per call. A Worker must not keep a socket open between
// requests (each request may run on a different copy of the Worker), and in
// step 6 Hyperdrive keeps the pool so these connections become cheap.
export function neonDatabase(connectionString: string): Database {
  return {
    async readOnly(work) {
      const client = new Client({
        connectionString,
        // Fail fast instead of hanging the tool call when Neon is unreachable.
        connectionTimeoutMillis: 10_000,
        // Postgres stops any statement that runs longer than this.
        statement_timeout: 10_000,
      });
      // Without a listener, a connection dropped by the server would surface
      // as an unhandled 'error' event and crash the request. With one, it is
      // logged, and the query that was waiting fails with a normal error the
      // tool turns into a recoverable message.
      client.on("error", (error) => console.error("Postgres connection error:", error.message));

      // Connect OUTSIDE the transaction's try: if connecting fails there is
      // nothing to roll back, and pg would queue a ROLLBACK on a client that
      // never connected, waiting forever. A failed connect still reaches the
      // outer finally, which closes the socket.
      try {
        await client.connect();
        try {
          await client.query("BEGIN READ ONLY");
          const query: QueryFn = async <Row extends object>(sql: string, params: readonly unknown[] = []) =>
            (await client.query<Row & Record<string, unknown>>(sql, [...params])).rows;
          const result = await work(query);
          await client.query("COMMIT");
          return result;
        } catch (error) {
          // Best effort: the connection may already be gone.
          await client.query("ROLLBACK").catch(() => {});
          throw error;
        }
      } finally {
        await client.end().catch(() => {});
      }
    },
  };
}
