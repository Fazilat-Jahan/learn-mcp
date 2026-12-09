# Step 09 notes: generative UI with MCP Apps

Live MCP server: https://learn-mcp-step-09.fazilat-jahan.workers.dev/mcp

## What this step adds

- **Three React widgets**, each a self-contained `ui://` resource served with the MCP Apps MIME type (`text/html;profile=mcp-app`), built only with the standard `@modelcontextprotocol/ext-apps` APIs (`registerAppTool`, `registerAppResource`, `useApp`, `useHostStyles`). Nothing Claude-only or ChatGPT-only (no `window.openai`).

  | Widget | Shown with | What the user can do in it | Tool it calls back through the host |
  | --- | --- | --- | --- |
  | OrdersTable (`ui://stockroom/orders-table.html`) | `list_orders` | sort the columns, Load more (20 at a time, up to 200 rows) | `list_orders`, with the cursor and the same filters |
  | SalesChart (`ui://stockroom/sales-chart.html`) | `get_sales_summary` | switch Month / Product / Customer for the same period, hover or tab to a bar for its numbers, Show the numbers (table) | `get_sales_summary`, then `updateModelContext` so the model knows what is on screen |
  | OrderForm (`ui://stockroom/order-form.html`) | `open_order_form` (new, read-only) | pick a customer and products from the company's own lists, review, Create order | `create_order`, once, after the review step; then `updateModelContext` with the new order |

- **One schema for server and widget.** `src/schemas/sales.ts` holds the Zod input and output schemas of the four widget tools. The tools register them, and each widget parses its `structuredContent` with the same schema; the order form checks the draft with `create_order`'s own input schema before sending it.
- **Build.** `npm run build:widgets` (`scripts/build-widgets.ts`) runs Vite 8 with `vite-plugin-singlefile` once per folder in `widgets/`, and writes the HTML into `src/widgets/html.generated.ts` (git-ignored). The build fails if a widget loads anything from the network, is over 600 KB, or hands React raw HTML. `npm run deploy` always rebuilds; `dev`, `test` and `typecheck` rebuild only when a widget or schema changed.
- **Choosing the screen.** The descriptions of `list_orders` (table), `get_sales_summary` (chart), `open_order_form` (form), `create_order` and `answer_business_question` each say which question they answer, which screen they show, and when to use another tool instead.
- **A local test host:** `npm run widgets:preview` opens `preview/` on http://localhost:5174. It loads each built widget into a sandboxed iframe through the ext-apps `AppBridge`, as Claude and ChatGPT do, and feeds it sample results for each state (data, empty, tool error, waiting), in light or dark, with the widget's own tool calls answered from samples (or made to fail). It logs every tool call and model-context update the widget sends. One sample customer is named `<img src=x onerror="alert(1)">`, to check that it shows as text (book lesson 20.7, field guide F1).
- **CI:** `.github/workflows/step-09.yml` builds the widgets, type-checks everything and runs step 8's retrieval question set.

## Choices and why

- **Vite with `vite-plugin-singlefile`**, the setup in the official MCP Apps build guide. The host's iframe blocks outside scripts, so each widget must be one file. I left out `@vitejs/plugin-react`: Vite 8 compiles JSX itself, and fast refresh doesn't help a widget that is built once.
- **The HTML as a generated TypeScript module**, not a `.html` import, so Wrangler, Vitest and tsc all load it the same way with no loader rules.
- **A new `open_order_form` tool** instead of putting the form on `create_order`: opening a form reads only, and the write happens when the user presses Create order. The model can still call `create_order` directly when the user gives every detail in the chat (and in a client with no widgets).
- **Size:** each widget is about 460 KB minified (132 KB gzipped), mostly React DOM, Zod and the MCP protocol types. Hosts fetch a widget once per conversation, and the three add about 400 KB gzipped to the Worker, well under the free plan's 3 MiB.
- **Payloads:** a 50-order page with its text answer is under 30 KB (tested); the chart has at most 36 groups; the form lists at most 500 customers and 500 products.
- **Chart:** one series, one hue, validated with the dataviz skill's palette checker (`#2563eb` on light, `#4f8ff7` on dark), bars at most 24 px with a rounded data end, direct labels only on the largest and the latest column, hover and keyboard tooltips, and a table of every value.
- **Theme:** `useHostStyles` applies the host's theme, colours and fonts; the CSS falls back to its own light and dark colours with `light-dark()` when a host sends none.

## Testing checklist: Claude (web and Desktop) and ChatGPT

Connect `https://learn-mcp-step-09.fazilat-jahan.workers.dev/mcp` as a custom connector (Claude) or a custom MCP server in ChatGPT Plugins, sign in, and pick the company. Then:

Tested on 2026-12-10 in claude.ai (Alice, shared tier) and ChatGPT (Bob, dedicated tier), both in the dark theme. A ticked item was seen in a screenshot; the client is named after it. Unticked items haven't been tried yet.

**Rendering**
- [x] "Show me last month's orders" draws the OrdersTable (not a chart), with a caption counting every matching order. **claude.ai** (`claude.png`) and **ChatGPT** (`chatgpt.png`): "29 orders match (2026-11-01 to 2026-11-30), revenue 346,010. Showing 20.", with sortable column headers and a Load more button. Both models picked `list_orders`, not a chart.
- [x] "How have sales been doing by month this year?" draws the SalesChart as columns, with the latest month labelled. **claude.ai** (`claude-2.png`): 11 monthly columns (Jan to Nov 2026), Month / Product / Customer buttons, value labels only on the largest month (Mar, 372.8K) and the latest (Nov, 346K), and "Show the numbers". Not yet tried in ChatGPT.
- [ ] "Who are our top 5 customers?" draws the SalesChart as ranked bars.
- [ ] "I need to enter a new order for Al-Madina Mart: 3 bags of Basmati Rice 5kg" draws the OrderForm with the customer and the line already filled in.
- [ ] A long product or customer name wraps instead of being cut off; the table scrolls inside the widget past about 12 rows. *Partly seen:* the 20-row table scrolls inside the widget, with a sticky header, in both clients. Wrapping of a long name isn't shown yet.

**Theming**
- [ ] Switch the app between light and dark: text, borders, bars and inputs stay readable in both, and the widget background matches the chat's card. *Dark seen in both clients:* text, borders and bars are readable and the widget sits on the chat's own dark card. The light theme hasn't been tried yet.
- [ ] Tab through each widget: every button, bar and form field shows a focus ring.

**Tool callbacks (widget → host → server)**
- [ ] OrdersTable: Load more appends 20 orders; the caption's count doesn't change; sorting a column re-orders only the rows on screen.
- [ ] SalesChart: Product, then Customer, redraws for the same period; then ask "which of those is biggest?" and check the model answers about what is on screen.
- [ ] OrderForm: Review order, then Create order, shows the new SO number; ask "what was the total of the order I just created?" and check the model knows it without creating a second order.

**Error states**
- [ ] OrderForm: Review with no customer, or with quantity 2.5, lists what to fix and sends nothing.
- [ ] "Show orders from 2026-12-01 to 2026-01-01" (dates the wrong way round): the widget shows the tool's error message, not a blank frame.
- [ ] "Show orders for customer zzzz" shows "No orders match", not an empty table.
- [ ] A member removed from the company, or a revoked connection: the next call is refused, and the widget shows the error.

**Fallback**
- [ ] Ask the same questions in a client with no MCP Apps support (or the MCP Inspector): each tool's text answer alone is enough.

### What to watch for between clients

Seen so far: the OrdersTable looks the same in claude.ai and ChatGPT (same layout, columns, scroll and button), and both clients applied the dark theme. Claude shows the widget in a card titled with the connector and tool ("Alice · list_orders"); ChatGPT shows "Opened List orders" above it. Each client also wrote its own text answer under the widget from the tool's text result. The rest are still to check:

- **Cached widgets.** After a redeploy, Claude Desktop keeps the old widget until it is fully quit and reopened. ChatGPT may keep the old one until the connector is refreshed in its settings.
- **Confirmation for writes.** `create_order` is marked as a write (`readOnlyHint: false`). A client may ask the user to approve it even when the form calls it, so the user may confirm twice (the form's review, then the client's prompt). Note what each client does.
- **`updateModelContext`.** If a client doesn't support it, the call is refused quietly and the widget still works, but the model won't know about the chart switch or the new order until the user mentions it. Check the two follow-up questions above in each client.
- **Theme variables.** Each host sends its own colours and fonts. Where one sends none, the widget uses its own light and dark fallbacks.
- **Widget height.** Each host sets its own maximum height. The table scrolls inside the widget either way.

## Tests

Run on 2026-12-09 against the step-09-test branch (`npm test`, one file at a time).

- **Full run:** 271 passed, 12 skipped, in 17 of 18 files. The one failing file is `test/auth.test.ts`: its setup (sign-up with password hashing on the local D1 copy, no Neon) times out at 60 seconds on this WSL disk, so 12 of its tests never run. That is the same failure recorded in every step 7 and step 8 run, before any step 9 change, and a rerun failed the same way.
- **Widgets** (`test/widgets.test.ts`, 26 tests):
  - the three `ui://` resources are listed with `text/html;profile=mcp-app` and `prefersBorder: true`, and each reads as one self-contained page under 600 KB, with no `<script src>`, no http(s) URL and an empty CSP; an unknown `ui://` URI is an error;
  - only `list_orders`, `get_sales_summary` and `open_order_form` name a widget, each the right one, all visible to the model; their descriptions name their screen and point to the others;
  - each tool's `structuredContent` passes the widget's own schema; a 50-order page with its text answer is under 30 KB;
  - the widgets' callbacks work end to end: Load more with the cursor and the same filters, regrouping the chart for the same period (same totals), and the form's checked draft accepted by `create_order`, whose total matches the form's estimate;
  - the widgets' pure logic: paging arguments never carry a company ID, sorting, scales, month labels, and the form's checks (prefilled names that don't exist in the company are left out and reported, never guessed).
- **Tenant isolation:** `open_order_form` is in the data matrix and the cross-tenant suite (company A sees nothing of B's, and an `org_id` argument is refused). Companies A and B list the same three widget pages and read byte-identical HTML with nothing of B's in it; guessed URIs such as `ui://org/<B>/orders` are refused. A widget's tool call is an ordinary `/mcp` call with the user's token, so the same gate and row-level security apply (TENANCY.md, section 6).
- **Build checks:** `npm run build:widgets` fails on a widget that loads from the network, is over budget, or hands React raw HTML (it caught a comment of mine that named the forbidden prop).

## End-of-step grades

| Area | Before | After two rounds (correctness re-graded with the real clients, 2026-12-10) | Evidence |
| --- | --- | --- | --- |
| Correctness | 8.5 | 9.0, then 9.3 after the real clients | All tests pass but the pre-existing auth timeout. Round 1 fixed a race in the chart (a late regroup could overwrite a newer answer from the model) and added the local test host. In the real clients (screenshots), both widgets that were tried render correctly, with the right data, and the models picked the right screen: the OrdersTable in claude.ai and ChatGPT, the SalesChart in claude.ai, in the dark theme. Not yet seen in a real client: the widgets' own tool calls (Load more, the chart's buttons, Create order), the OrderForm, the light theme and the error states, so it stays below 9.5. |
| Security and tenant isolation | 9.5 | 9.5 | Strict schemas, every widget call through the user's token, server re-checks in `create_order`, empty CSP, no raw HTML, cross-tenant suite extended. |
| Clarity | 9.0 | 9.5 | Comments explain why, one shared schema file, TENANCY.md section 6, this file, and the local test host. |

## Screenshots

- `claude.png`: claude.ai, Alice (shared tier), "Show me last month's orders". The OrdersTable widget from `list_orders`: 29 November orders, revenue 346,010, 20 shown, sortable columns, Load more, in the dark theme.
- `claude-2.png`: claude.ai, Alice, "How have sales been doing by month this year?". The SalesChart widget from `get_sales_summary`: monthly columns with Month, Product and Customer buttons, dark theme.
- `chatgpt.png`: ChatGPT, Bob (dedicated tier), "Show me last month's orders". The same OrdersTable widget, with the same layout, in the dark theme.

Alice and Bob show the same numbers (29 orders, 346,010) because both companies were seeded from the same demo data, not because one sees the other's rows. `tenant:where` shows Alice's 360 orders only in the shared database and Bob's 360 only in the enterprise database.

## Practice questions

Practice: (to add)

## Reflection

- **What I learned:** MCP Apps let a tool return an interactive React widget that renders inside Claude and ChatGPT, using only the standard ext-apps APIs so the same widget works in both. The model chooses the table, chart or form from the tool descriptions, and every tool a widget calls back still re-checks the caller's company.
- **What was hard, and how I got past it:** My .dev.vars had the enterprise database instead of neondb, which would have wiped it in tests until Claude caught it. My slow computer made tests and installs take a long time, and WSL's IPv6 kept timing out on Neon.
- **What I will learn next on my own:** How skills over MCP in step 10 let the server teach the model a playbook, with a shared skill for everyone and one for each company.
