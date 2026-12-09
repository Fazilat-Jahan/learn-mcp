// Finds a Neon connection string for the Node.js scripts (migrate, seed and the
// test setup), WITHOUT ever printing it: a connection string holds a password.
//
// Values come from the environment first (CI sets them there), then from the
// git-ignored .dev.vars file in the step folder.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

// The three Neon branches this step uses, by the name you pass to --db. These
// connection strings use the OWNER role: migrations, seeding and test setup
// only. The Worker never sees them; it reaches Neon through Hyperdrive as
// stockroom_connector.
export const DATABASES = {
  dev: "DATABASE_URL", // the dev-07 branch, for experiments and `npm run dev`
  step07: "STEP07_DATABASE_URL", // the step-07 branch the deployed Worker uses
  test: "TEST_DATABASE_URL", // the step-07-test branch, owned by the test run
} as const;
export type DatabaseName = keyof typeof DATABASES;

// The least-privilege role the Worker connects as (db/migrations/0006).
export const CONNECTOR_ROLE = "stockroom_connector";

// Its password on each branch, generated locally and kept only in .dev.vars.
export const CONNECTOR_PASSWORDS = {
  dev: "CONNECTOR_PASSWORD_DEV",
  step07: "CONNECTOR_PASSWORD_STEP07",
  test: "CONNECTOR_PASSWORD_TEST",
} as const satisfies Record<DatabaseName, string>;

const stepRoot = path.resolve(import.meta.dirname, "..", "..");

export function readDevVars(): Record<string, string | undefined> {
  const file = path.join(stepRoot, ".dev.vars");
  return existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
}

// The tenant databases on every branch. "shared" is the database named in the
// branch's connection string (neondb): the shared tables and the tenants
// catalog. "enterprise" is the dedicated database for the enterprise tier, on
// the same branch, so it shares the branch's roles (one stockroom_connector,
// one password) but none of its tables. Migrations run on every one of them.
export const TENANT_DATABASES = ["shared", "enterprise"] as const;
export type TenantDatabase = (typeof TENANT_DATABASES)[number];
export const DEDICATED_DATABASE_NAME = "enterprise";

// The owner's connection string for one database on one branch. The
// enterprise database's string is the branch's string with the database name
// swapped, built in memory, so .dev.vars needs one string per branch.
export function connectionString(name: DatabaseName, database: TenantDatabase = "shared"): string {
  const value = readVariable(DATABASES[name]);
  if (database === "shared") return value;
  const url = new URL(value);
  url.pathname = `/${DEDICATED_DATABASE_NAME}`;
  return url.toString();
}

function readVariable(variable: string): string {
  const value = process.env[variable] ?? readDevVars()[variable];
  if (value === undefined || value.trim() === "") {
    throw new Error(`${variable} is not set. Add it to .dev.vars (see .dev.vars.example).`);
  }
  return value;
}

export function connectorPassword(name: DatabaseName): string {
  return readVariable(CONNECTOR_PASSWORDS[name]);
}

// The connector's connection string for a branch: the owner's string with the
// user and password swapped. `direct` drops Neon's "-pooler" host, because
// Hyperdrive is the pool and should talk to the database itself. Built in
// memory when needed, so the full string is never written to a file.
export function connectorConnectionString(
  name: DatabaseName,
  { direct = true, database = "shared" as TenantDatabase } = {},
): string {
  const url = new URL(connectionString(name, database));
  url.username = CONNECTOR_ROLE;
  url.password = connectorPassword(name);
  if (direct) url.hostname = url.hostname.replace("-pooler", "");
  return url.toString();
}

// Reads `--db=<name>` from the command line; dev by default, so a script never
// touches the deployed branch unless you name it.
export function databaseFromArgs(argv: string[]): DatabaseName {
  const flag = argv.find((a) => a.startsWith("--db="));
  const name = flag === undefined ? "dev" : flag.slice("--db=".length);
  if (!(name in DATABASES)) {
    throw new Error(`--db must be one of: ${Object.keys(DATABASES).join(", ")}.`);
  }
  return name as DatabaseName;
}

// Reads `--database=<shared|enterprise>`; shared by default.
export function tenantDatabaseFromArgs(argv: string[]): TenantDatabase {
  const flag = argv.find((a) => a.startsWith("--database="));
  const name = flag === undefined ? "shared" : flag.slice("--database=".length);
  if (!(TENANT_DATABASES as readonly string[]).includes(name)) {
    throw new Error(`--database must be one of: ${TENANT_DATABASES.join(", ")}.`);
  }
  return name as TenantDatabase;
}

// The host and database name, which tell targets apart without revealing the password.
export function describeTarget(name: DatabaseName, url: string): string {
  const parsed = new URL(url);
  return `${name} (${parsed.hostname}/${decodeURIComponent(parsed.pathname.slice(1))})`;
}
