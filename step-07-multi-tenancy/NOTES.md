# Step 07 notes: multi-tenancy

Live MCP server: https://learn-mcp-step-07.fazilat-jahan.workers.dev/mcp

## Screenshots

Both companies were seeded with the same demo data, so their older orders look the same. SO-10361 exists only in Bob's company.

- `claude.png`: Alice (shared tier) in claude.ai lists her own orders, and "order SO-10001 from Bob's company" is refused.
- `claude-2.png`: Alice's newest order is still SO-10360, so Bob's new order is not visible to her.
- `chatgpt.png`: Bob (dedicated tier, enterprise database) in ChatGPT creates SO-10361 and sees it as his newest order.
- `chatgpt-2.png`: Bob asks for Alice's company's orders in ChatGPT and gets none of them.
- `chatgpt-3.png`: Bob in ChatGPT, connected to his own company where he is admin: "Change our currency to USD" asks for the first-time settings instead of being refused, and "Show me orders from Alice's company" is refused.

## Where each company's orders live

Checked with `npm run tenant:where -- --org=<organization ID> --db=step07` on 2026-12-08.

| Company | Tier (tenants catalog) | Shared database (`neondb`) | Enterprise database (`enterprise`) |
| --- | --- | --- | --- |
| Alice's company | shared (no catalog row) | 360 orders, 12 customers | 0 orders, 0 customers |
| Bob's company | dedicated -> `HYPERDRIVE_ENTERPRISE` | 0 orders, 0 customers | 361 orders, 12 customers |

Alice's orders are all in the shared database. Bob's are all in the enterprise database: the 360 seeded orders plus SO-10361, which he created in ChatGPT. Neither company has any rows in the other's database.

## Test results

Full details are in [TENANCY.md](TENANCY.md#5-test-results). In short, on 2026-12-08:

- **The cross-tenant suite passed** in both full runs, for the shared-tier and the dedicated-tier company. No test failed an assertion in any run; every failure was a timeout or a dropped connection to Neon.
- **`test/auth.test.ts` times out on my WSL disk at the sign-up step.** Its two setup steps sign a new user up (password hashing and the local D1 database, no Neon) and hit the 60-second limit, so 12 of its 17 tests never ran. It timed out in all four runs, including once on its own. The same file passed in step 6 (180 of 180 tests).

## Reflection

- **What I learned:** One deployment can serve many companies safely: most companies share tables with row-level security, while an enterprise company gets its own database through its own Hyperdrive config, and no tool knows which tier it uses. The company comes only from the token, membership and role are checked on every call, and switching companies means reconnecting. Bob's new order SO-10361 never appeared for Alice, even though both companies started with the same data.
- **What was hard, and how I got past it:** Testing two users at once: my browser remembered one user's sign-in, so I used an incognito window for Bob and cleared the site's cookies when the wrong user was connected. Bob's invitation sign-in failed with a 500 and a connect attempt hit Error 1101, which we tracked down with wrangler tail.
- **What I will learn next on my own:** How pgvector in step 8 adds search by meaning inside the same tables, under the same row-level security, so each company only searches its own documents.
