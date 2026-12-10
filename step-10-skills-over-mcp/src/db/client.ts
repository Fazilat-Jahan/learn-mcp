import { Client } from "pg";
import type { TenantContext } from "../tenant";

// The only file that imports the Postgres driver, and the only place a
// transaction is opened or the company is set. Tools get a Database and never
// see a connection, so they can't run a query outside forTenant, forget the
// company, or set it from anything but the verified token.

// Runs one parameterized SQL statement and returns its rows. Values always go
// in `params` ($1, $2, ...), never into the SQL text, so no value can change
// what the statement does.
export type QueryFn = <Row extends object>(sql: string, params?: readonly unknown[]) => Promise<Row[]>;

// Whose data a tool call may touch: the tenant context from the verified
// access token (src/tenant/context.ts), never from tool arguments. A
// transaction needs the company (for app.tenant_id) and its placement (for the
// tenant router, src/db/router.ts, to pick the database).
export type { TenantContext };
export type TenantScope = Pick<TenantContext, "orgId" | "tier" | "databaseBinding">;

export interface TenantOptions {
  // Read-only by default: Postgres itself then refuses any write, so a mistake
  // in a read tool's query can't change data. create_order passes false.
  readOnly?: boolean;
}

export interface Database {
  // Opens a transaction, sets app.tenant_id to ctx.orgId FOR THIS TRANSACTION
  // ONLY, runs `work`, and commits (or rolls everything back if it throws).
  // Row-level security (db/migrations/0007) reads app.tenant_id, so every
  // query in `work` sees and writes only this company's rows.
  forTenant<T>(ctx: TenantScope, work: (query: QueryFn) => Promise<T>, options?: TenantOptions): Promise<T>;
}

// A new connection per call. A Worker must not keep a socket open between
// requests (each request may run on a different copy of the Worker). Through
// Hyperdrive that is cheap: the "connection" is to Hyperdrive, which hands the
// transaction a warm connection from its pool next to Neon.
export function neonDatabase(connectionString: string): Database {
  return {
    async forTenant(ctx, work, { readOnly = true } = {}) {
      // Fail closed before touching the network: no company, no query.
      if (typeof ctx.orgId !== "string" || ctx.orgId.trim() === "") {
        throw new Error("forTenant needs the caller's company.");
      }
      // One retry when the CONNECTION fails (not when a query is wrong). A
      // transaction whose connection drops is rolled back by Postgres, so
      // running it again from the start is safe, for reads and for writes,
      // with one exception: a drop while COMMIT is in flight, when we can't
      // know whether the commit landed. Then we never retry, and the tool
      // reports the failure instead of risking a second order.
      try {
        return await runTransaction(connectionString, ctx, work, readOnly);
      } catch (error) {
        if (!(error instanceof ConnectionLost) || error.duringCommit) throw unwrap(error);
        console.error("Postgres connection lost; retrying the transaction once:", safeErrorSummary(error.cause));
        await new Promise((resolve) => setTimeout(resolve, 250));
        try {
          return await runTransaction(connectionString, ctx, work, readOnly);
        } catch (again) {
          throw unwrap(again);
        }
      }
    },
  };
}

// A connection-level failure, marked with whether COMMIT had been sent.
class ConnectionLost extends Error {
  constructor(
    override readonly cause: unknown,
    readonly duringCommit: boolean,
  ) {
    super("connection lost");
  }
}
const unwrap = (error: unknown) => (error instanceof ConnectionLost ? error.cause : error);

// Only the network counts: a refused, reset or closed connection, or a
// timeout. A Postgres error carries a five-character SQLSTATE code (42501,
// 23505, ...): the statement reached the database and was refused, and
// retrying won't help. An error thrown by the tool's own code isn't retried either.
function isConnectionError(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return false;
  return (
    (typeof code === "string" && /^(ECONN|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN)/.test(code)) ||
    (typeof message === "string" && /connection terminated|socket has been closed|timeout|ECONN|network/i.test(message))
  );
}

async function runTransaction<T>(
  connectionString: string,
  ctx: TenantScope,
  work: (query: QueryFn) => Promise<T>,
  readOnly: boolean,
): Promise<T> {
  const client = new Client({
    connectionString,
    // Fail fast instead of hanging the tool call when Neon is unreachable.
    connectionTimeoutMillis: 10_000,
    // Postgres stops any statement that runs longer than this.
    statement_timeout: 10_000,
  });
  // Without a listener, a connection dropped by the server would surface as
  // an unhandled 'error' event and crash the request. With one, it is logged
  // (the message only), and the query that was waiting fails with a normal
  // error the tool turns into a recoverable message.
  client.on("error", (error) => console.error("Postgres connection error:", error.message));

  let committing = false;
  // Connect OUTSIDE the transaction's try: if connecting fails there is
  // nothing to roll back, and pg would queue a ROLLBACK on a client that never
  // connected, waiting forever. A failed connect still reaches the outer
  // finally, which closes the socket.
  try {
    await client.connect();
    try {
      await client.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
      // The third argument, true, makes the setting LOCAL: it ends with this
      // transaction. Hyperdrive pools connections in transaction mode, so the
      // next transaction on this connection may be another company's; a
      // session-wide SET would still be there for it. The company is a
      // parameter ($1), never part of the SQL text.
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
      const query: QueryFn = async <Row extends object>(sql: string, params: readonly unknown[] = []) =>
        (await client.query<Row & Record<string, unknown>>(sql, [...params])).rows;
      const result = await work(query);
      committing = true;
      await client.query("COMMIT");
      return result;
    } catch (error) {
      // Best effort: the connection may already be gone. A rollback undoes
      // every write in `work`, so a failed create_order saves nothing.
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } catch (error) {
    throw isConnectionError(error) ? new ConnectionLost(error, committing) : error;
  } finally {
    await client.end().catch(() => {});
  }
}

// What may be logged about a database error: its class and Postgres's own
// message and code. Never `detail`, `where` or the parameters: for a unique or
// foreign key violation, `detail` holds the row's values
// ("Key (org_id, order_ref)=(org_x, SO-10042) already exists"), and logs are
// read by people and tools that must not see one company's rows (book lesson 19.10).
export function safeErrorSummary(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? `${error.message} (code ${code})` : error.message || error.name;
  }
  return "unknown error";
}
