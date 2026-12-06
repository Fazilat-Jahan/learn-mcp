// Finds a Neon connection string for the Node.js scripts (migrate, seed and the
// test setup), WITHOUT ever printing it: a connection string holds a password.
//
// Values come from the environment first (CI sets them there), then from the
// git-ignored .dev.vars file in the step folder.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

// The three Neon branches this step uses, by the name you pass to --db.
export const DATABASES = {
  dev: "DATABASE_URL", // the dev branch, for experiments and `npm run dev`
  step05: "STEP05_DATABASE_URL", // the step-05 branch the deployed Worker uses
  test: "TEST_DATABASE_URL", // the step-05-test branch, owned by the test run
} as const;
export type DatabaseName = keyof typeof DATABASES;

const stepRoot = path.resolve(import.meta.dirname, "..", "..");

export function readDevVars(): Record<string, string | undefined> {
  const file = path.join(stepRoot, ".dev.vars");
  return existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
}

export function connectionString(name: DatabaseName): string {
  const variable = DATABASES[name];
  const value = process.env[variable] ?? readDevVars()[variable];
  if (value === undefined || value.trim() === "") {
    throw new Error(`${variable} is not set. Add it to .dev.vars (see .dev.vars.example).`);
  }
  return value;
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
