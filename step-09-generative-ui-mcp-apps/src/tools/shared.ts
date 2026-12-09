// Helpers every sales tool shares.
import { safeErrorSummary } from "../db/client";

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
// internal detail, and no word on what to do. Instead a summary of the real
// error goes to the Worker's logs (Observability in the Cloudflare dashboard),
// without the row values Postgres puts in an error's detail, and the model gets
// a safe message that says nothing changed and what to do next.
export function databaseError(attempted: string, error: unknown, { writes = false } = {}) {
  console.error(`sales database failed while trying to ${attempted}:`, safeErrorSummary(error));
  const unchanged = writes
    ? "Nothing was saved: the whole change runs in one transaction, so it was rolled back."
    : "Nothing was changed (this tool only reads).";
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `Couldn't ${attempted}: the sales database didn't respond. ${unchanged} This is usually temporary: try again in a moment, and tell the user if it keeps failing.`,
      },
    ],
  };
}

// The shared "embeddings model failed" tool error, like databaseError: a
// summary of the real error goes to the logs, and the model gets a safe
// message that says nothing changed and what to do next.
export function embeddingError(attempted: string, error: unknown) {
  console.error(`embeddings model failed while trying to ${attempted}:`, safeErrorSummary(error));
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `Couldn't ${attempted}: the embeddings model (Workers AI) didn't respond. Nothing was changed. Try again in a moment, and tell the user if it keeps failing. Don't answer from general knowledge instead.`,
      },
    ],
  };
}

// The 403-style answer an admin-only tool gives a member. The role was read
// from the member table on THIS request, so a demotion counts at once. The
// text tells the model not to retry, so it doesn't loop on a refusal.
export function adminOnly(ctx: { role: "admin" | "member" }, action: string) {
  if (ctx.role === "admin") return null;
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `Forbidden (403): only company admins can ${action}, and you are a member. Nothing was changed. Don't retry; ask one of your company's admins.`,
      },
    ],
  };
}
