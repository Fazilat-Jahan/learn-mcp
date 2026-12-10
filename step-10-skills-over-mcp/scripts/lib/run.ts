// Runs a script's main function and turns an expected failure (a missing
// connection string, an edited migration, a bad --org) into one clear line
// instead of a stack trace. The exit code is still 1, so CI sees the failure.
export function run(main: () => Promise<void>): void {
  main().catch((error: unknown) => {
    console.error(`Error: ${describe(error)}`);
    process.exitCode = 1;
  });
}

// A network failure can arrive as an AggregateError with an empty message (one
// error per address tried), so show each one's code instead of a blank line.
// Codes and messages only: never a connection string.
function describe(error: unknown): string {
  if (error instanceof AggregateError && error.message === "") {
    return error.errors.map((e: { code?: string; message?: string }) => e.code ?? e.message ?? "unknown").join(", ") || "network error";
  }
  return error instanceof Error ? error.message || error.name : String(error);
}
