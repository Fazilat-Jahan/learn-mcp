// A local test host for the widgets (book: MCP Apps field guide F1, "Testing
// a page"): it loads each BUILT widget into a sandboxed iframe, as Claude and
// ChatGPT do, speaks the standard MCP Apps protocol to it through the
// ext-apps AppBridge, and feeds it sample results for each state. The
// widgets' own tool calls are answered from samples too, and everything the
// widget sends (tool calls, model-context updates) is logged on the right.
//
//   npm run widgets:preview      then open the URL it prints
//
// It uses no server, no database and no sign-in: it checks the pages, not
// the tools (the tests and the real clients check those).
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import { WIDGET_HTML, type WidgetName } from "../src/widgets/html.generated";
import { createdOrder, emptyForm, emptyOrders, emptySummary, orderForm, ordersPage, salesSummary } from "./samples";

type Result = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
type State = "data" | "empty" | "tool error" | "waiting (no result)";

const ok = (structuredContent: object, text = "(the tool's text answer)"): Result => ({
  content: [{ type: "text", text }],
  structuredContent: structuredContent as Record<string, unknown>,
});
const toolError = (text: string): Result => ({ content: [{ type: "text", text }], isError: true });

// What the model's tool call returned, per widget and state.
const FIRST_RESULT: Record<WidgetName, Record<Exclude<State, "waiting (no result)">, Result>> = {
  "orders-table": {
    data: ok(ordersPage(undefined)),
    empty: ok(emptyOrders),
    "tool error": toolError("from (2026-12-01) is after to (2026-01-01). Swap them or widen the range."),
  },
  "sales-chart": {
    data: ok(salesSummary("month")),
    empty: ok(emptySummary),
    "tool error": toolError("Couldn't summarize sales: the sales database didn't respond. Nothing was changed (this tool only reads)."),
  },
  "order-form": {
    data: ok(orderForm),
    empty: ok(emptyForm),
    "tool error": toolError("Couldn't open the order form: the sales database didn't respond."),
  },
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const widgetSelect = $<HTMLSelectElement>("widget");
const stateSelect = $<HTMLSelectElement>("state");
const dark = $<HTMLInputElement>("dark");
const failCalls = $<HTMLInputElement>("failCalls");
const log = $<HTMLPreElement>("log");
let iframe = $<HTMLIFrameElement>("view");
let bridge: AppBridge | null = null;

for (const name of Object.keys(WIDGET_HTML)) widgetSelect.add(new Option(name, name));
for (const state of ["data", "empty", "tool error", "waiting (no result)"]) stateSelect.add(new Option(state, state));

function write(line: string) {
  log.textContent = `${new Date().toLocaleTimeString()} ${line}\n${log.textContent}`;
}

// The widget's own tool calls, answered from the samples.
async function answer(name: string, args: Record<string, unknown>): Promise<Result> {
  write(`widget called ${name} ${JSON.stringify(args)}`);
  await new Promise((resolve) => setTimeout(resolve, 600)); // let the loading state show
  if (failCalls.checked) return toolError(`Couldn't ${name}: the sales database didn't respond. Nothing was saved.`);
  if (name === "list_orders") return ok(ordersPage(args.cursor as string | undefined, (args.limit as number | undefined) ?? 20));
  if (name === "get_sales_summary") return ok(salesSummary(args.group_by as "month" | "product" | "customer"), `Sales by ${String(args.group_by)}: ...`);
  if (name === "create_order") return ok(createdOrder(args as Parameters<typeof createdOrder>[0]), "Created order SO-11001 ...");
  return toolError(`Unknown tool ${name}.`);
}

async function load() {
  const name = widgetSelect.value as WidgetName;
  const state = stateSelect.value as State;
  document.body.classList.toggle("dark", dark.checked);
  await bridge?.close().catch(() => {});

  // A fresh iframe each time, sandboxed like a real host's: scripts and
  // forms, but no same-origin access to this page.
  const fresh = iframe.cloneNode() as HTMLIFrameElement;
  iframe.replaceWith(fresh);
  iframe = fresh;
  iframe.srcdoc = WIDGET_HTML[name];

  bridge = new AppBridge(null, { name: "Stockroom preview host", version: "1.0.0" }, { serverTools: {}, updateModelContext: { text: {} } });
  bridge.setHostContext({ theme: dark.checked ? "dark" : "light", displayMode: "inline", platform: "web" });
  bridge.oncalltool = async (params) => answer(params.name, params.arguments ?? {});
  bridge.onupdatemodelcontext = async (params) => {
    write(`widget updated the model's context: ${JSON.stringify(params.content)}`);
    return {};
  };
  bridge.onsizechange = ({ height }) => {
    if (height !== undefined) iframe.style.height = `${height}px`;
  };
  bridge.oninitialized = () => {
    write(`${name} connected; state: ${state}`);
    if (state === "waiting (no result)") return;
    void bridge?.sendToolResult(FIRST_RESULT[name][state]);
  };
  await bridge.connect(new PostMessageTransport(iframe.contentWindow!, iframe.contentWindow!));
}

dark.addEventListener("change", () => {
  document.body.classList.toggle("dark", dark.checked);
  void bridge?.sendHostContextChange({ theme: dark.checked ? "dark" : "light" });
});
for (const control of [widgetSelect, stateSelect]) control.addEventListener("change", () => void load());
$<HTMLButtonElement>("reload").addEventListener("click", () => void load());
void load();
