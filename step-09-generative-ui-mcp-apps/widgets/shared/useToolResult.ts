// What every widget needs from the host, in one hook: connect to the host,
// follow its theme, receive the tool's result, check it against the tool's own
// Zod schema, and call tools back through the host.
//
// Standard MCP Apps only (@modelcontextprotocol/ext-apps): no window.openai,
// nothing Claude-only, so the same widget runs in Claude and ChatGPT.
import { type App, useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useCallback, useState } from "react";
import type { z } from "zod";

type ToolResult = Awaited<ReturnType<App["callServerTool"]>>;

// What a widget shows: waiting for the tool to run, its data, or an error the
// user can read. The data has already been checked against the schema.
export type WidgetState<T> =
  | { status: "waiting" }
  | { status: "ready"; data: T }
  | { status: "error"; message: string };

export type CallOutcome<T> = { ok: true; data: T; text: string } | { ok: false; message: string };

// The text a tool put in its result (its summary, or its error message).
function textOf(result: ToolResult): string {
  return result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

// Turns a tool result into what the widget draws. Every structured result is
// parsed with the tool's schema first: the widget never draws data it hasn't
// checked, and an old widget meeting a newer server says so instead of crashing.
export function readResult<T>(result: ToolResult, schema: z.ZodType<T>): CallOutcome<T> {
  if (result.isError) return { ok: false, message: textOf(result) || "The tool reported an error." };
  const parsed = schema.safeParse(result.structuredContent);
  if (!parsed.success) {
    return { ok: false, message: "The server sent data this screen doesn't recognize. Reload the chat, or ask for the answer as text." };
  }
  return { ok: true, data: parsed.data, text: textOf(result) };
}

export function useToolResult<T>(widgetName: string, schema: z.ZodType<T>) {
  const [state, setState] = useState<WidgetState<T>>({ status: "waiting" });

  const { app, error } = useApp({
    appInfo: { name: widgetName, version: "1.0.0" },
    capabilities: {},
    // Handlers are set here, BEFORE the app connects, so the first tool
    // result can't arrive before anyone is listening for it.
    onAppCreated: (created) => {
      created.ontoolresult = (result) => {
        const outcome = readResult(result, schema);
        setState(outcome.ok ? { status: "ready", data: outcome.data } : { status: "error", message: outcome.message });
      };
      created.ontoolcancelled = () => setState({ status: "error", message: "The request was cancelled before it finished." });
    },
  });

  // The host's theme (light or dark), colours and fonts, kept up to date when
  // the user switches theme. The CSS falls back to its own colours when a host
  // sends none.
  useHostStyles(app, app?.getHostContext());

  // Calls a tool on THIS server through the host. The host sends it with the
  // signed-in user's own token, so the server resolves the company exactly as
  // for the model's calls: the widget never sends (or knows) a company ID.
  const callTool = useCallback(
    async <R,>(name: string, args: Record<string, unknown>, resultSchema: z.ZodType<R>): Promise<CallOutcome<R>> => {
      if (app === null) return { ok: false, message: "This screen isn't connected to the chat yet. Try again in a moment." };
      try {
        return readResult(await app.callServerTool({ name, arguments: args }), resultSchema);
      } catch {
        // No answer is not the same as "nothing happened": the call may have
        // reached the server. Say so, so nobody blindly repeats a write.
        return {
          ok: false,
          message: "No answer came back from the server. Check your connection. If you were saving something, check whether it was saved (for an order, ask in the chat for today's orders) before you try again.",
        };
      }
    },
    [app],
  );

  const connectError = error === null ? null : "This screen couldn't connect to the chat. The answer above has the same data as text.";
  return { app, state, setState, callTool, connectError };
}
