// Runs a script's main function and turns an expected failure (a missing
// connection string, an edited migration, a bad --org) into one clear line
// instead of a stack trace. The exit code is still 1, so CI sees the failure.
export function run(main: () => Promise<void>): void {
  main().catch((error: unknown) => {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
