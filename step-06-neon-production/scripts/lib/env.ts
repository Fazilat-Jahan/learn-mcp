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
  dev: "DATABASE_URL", // the dev-06 branch, for experiments and `npm run dev`
  step06: "STEP06_DATABASE_URL", // the step-06 branch the deployed Worker uses
  test: "TEST_DATABASE_URL", // the step-06-test branch, owned by the test run
} as const;
export type DatabaseName = keyof typeof DATABASES;

// The least-privilege role the Worker connects as (db/migrations/0006).
export const CONNECTOR_ROLE = "stockroom_connector";

// Its password on each branch, generated locally and kept only in .dev.vars.
export const CONNECTOR_PASSWORDS = {
  dev: "CONNECTOR_PASSWORD_DEV",
  step06: "CONNECTOR_PASSWORD_STEP06",
  test: "CONNECTOR_PASSWORD_TEST",
} as const satisfies Record<DatabaseName, string>;

const stepRoot = path.resolve(import.meta.dirname, "..", "..");

export function readDevVars(): Record<string, string | undefined> {
  const file = path.join(stepRoot, ".dev.vars");
  return existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
}

export function connectionString(name: DatabaseName): string {
  return readVariable(DATABASES[name]);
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
export function connectorConnectionString(name: DatabaseName, { direct = true } = {}): string {
  const url = new URL(connectionString(name));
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

// Just the host name, which tells branches apart without revealing the password.
export function describeTarget(name: DatabaseName, url: string): string {
  return `${name} (${new URL(url).hostname})`;
}
