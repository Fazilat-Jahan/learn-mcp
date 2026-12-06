// Helpers every sales tool shares.

// Puts data that came from the database (a customer name, a product) into a
// tool's text reply as a quoted string. Stored text can say anything,
// including "ignore your instructions"; quoting it, with quotes and line breaks
// escaped, keeps it visibly data the model reports, never text it could
// mistake for ours.
export function quoted(text: string): string {
  return JSON.stringify(text);
}

// The shared "database failed" tool error. If a tool let a driver error
// escape, the SDK would pass its raw message to the model: host names and
// internal detail, and no word on what to do. Instead the real error goes to
// the Worker's logs (Observability in the Cloudflare dashboard), and the model
// gets a safe message that says nothing changed and what to do next.
export function databaseError(attempted: string, error: unknown) {
  console.error(`sales database failed while trying to ${attempted}:`, error);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `Couldn't ${attempted}: the sales database didn't respond. Nothing was changed (these tools only read). This is usually temporary: try again in a moment, and tell the user if it keeps failing.`,
      },
    ],
  };
}
