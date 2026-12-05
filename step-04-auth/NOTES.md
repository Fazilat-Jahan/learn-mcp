Live MCP URL: https://learn-mcp-step-04.fazilat-jahan.workers.dev/mcp

# Step 04 notes: Authorization with Better Auth and D1

## What this step adds

- **OAuth sign-in with Better Auth, stored in D1.** The Worker is both the MCP server and its own OAuth 2.1 authorization server. Better Auth's `mcp()` plugin issues the tokens and serves the discovery metadata. `cimd()` adds Client ID Metadata Documents, and `jwt()` holds the signing keys. Users, sessions, companies, memberships, OAuth clients, consents and keys live in the D1 database `learn-mcp-step-04-auth`. Sign-in uses email and password.
- **Companies and roles.** The organization plugin puts every user in a company (a tenant) with a role, `admin` or `member`. A new user gets a personal company on sign-up, with themselves as its admin.
- **Per-user notes in KV.** Every key is `org:<orgId>:user:<userId>:note:<noteId>`. Each user sees and changes only their own notes in the company they chose.
- **An admin-only tool.** `list_company_members` lists the people in the caller's company with their email and role. A member gets a clear "Forbidden (403)" tool error.

## How sign-in works

1. The client calls `/mcp` without a token. The server answers **401** with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.
2. The client reads that metadata, finds the authorization server (`/api/auth`) and its metadata, and sees `client_id_metadata_document_supported: true`.
3. The browser opens our **Sign in** page, where I create an account or sign in.
4. On **Choose a company**, I pick the company this connection is for.
5. On **Allow access**, I see which app is asking and where I'll be sent back to, then I allow it.
6. Better Auth redirects back to the client with a code. The client swaps the code (with PKCE) for an access token. The token's audience is this server's `/mcp`, and it carries the chosen company in a custom claim.
7. Every later `/mcp` call sends that token.

claude.ai detected OAuth from the 401 and used **Claude's CIMD client**: its `client_id` is the URL `https://claude.ai/oauth/mcp-oauth-client-metadata`, which our server fetched and checked. ChatGPT uses its own CIMD document, `https://chatgpt.com/oauth/client.json`. Dynamic Client Registration stays on only as a fallback for clients without CIMD.

## Three tenant-isolation decisions

1. **The company comes from the verified token, never from a tool argument.** The chosen company goes into the access token when it is issued. `/mcp` reads it only after checking the token's signature, issuer, audience and expiry. No tool, resource or prompt has a company or user parameter, and `list_company_members` takes no input at all.
   - Proved by (`test/auth.test.ts`): "issues a token for this server, carrying the user and the company they chose".
   - Proved by (`test/security.test.ts`): "rejects a token that names a company the user doesn't belong to" (403), plus the wrong-audience, expired, wrong-issuer, missing-`azp` and tampered-signature tests (all 401).
2. **The role is read from the member table on every request.** It is never taken from the token. A promotion, demotion or removal takes effect on the next call, even while the user's token is still valid.
   - Proved by (`test/auth.test.ts`): "refuses the admin tool to a member with a clear 403-style error", "re-reads the role on every request: a promotion works at once, with the same token" and "refuses a removed member on their next call, even with an unexpired token".
3. **KV keys are prefixed with the company and the user.** A list only searches the caller's own prefix, and a note ID taken from someone else has no key under the caller's prefix.
   - Proved by (`test/auth.test.ts`): "stores each note under the company and user prefix". Also by "doesn't let bob (same company) read, list, attach or delete Alice's note", the same test for carol (another company), and "still has Alice's note after the attempts".
   - Proved by (`test/store.test.ts`): the store asks KV only for the owner's own prefix.

## Security review fixes (prompt 8)

- **Tests for the CIMD fetcher.** I wrote our own fetcher because Better Auth's ships for Node.js only. The new tests cover:
  - each of 301, 302, 303, 307 and 308 is refused, never followed;
  - 304 Not Modified gets through, for Better Auth's `If-None-Match` revalidation;
  - plain HTTP, localhost, private, link-local and cloud-metadata addresses are refused without any fetch;
  - only GET and HEAD are allowed.
- **Fail closed on a weak secret.** The Worker refuses to start if `BETTER_AUTH_SECRET` is missing or shorter than 32 characters, instead of falling back to Better Auth's built-in default.
- **The consent page names where the code goes,** for example claude.ai or chatgpt.com. Anyone can register a client through Dynamic Client Registration with any name, so the redirect host is the honest clue.
- **New tests for existing protections:** every claim of the access token is checked, an unregistered redirect URI is refused, a `javascript:` redirect URI can't be registered, and errors never contain the secret or the token.

Fixes from the pre-commit review:

- **A removed member's refresh is refused properly.** It now gets OAuth's `invalid_grant` (400), so the app asks them to sign in again, instead of a 500 server error. Test: "refuses to refresh the token of a member who was removed from the company".
- **Nobody is left without a company.** Sign-in creates a personal company if the user belongs to none, for example because creating it at sign-up failed. Test: "gives a user who belongs to no company a new personal company when they sign in again".
- **More of the flow is tested:** refreshing a token keeps the same company, the ID token is refused at `/mcp` (it is signed with the same key but issued to the app, not to this server), and clicking Deny sends the user back with `access_denied`.
- **Left on purpose:**
  - Open Dynamic Client Registration stays, as the fallback the spec allows. PKCE is required.
  - The `notes` scope is not enforced yet; step 16 splits scopes per tool.
  - Better Auth's 30-second refresh-token retry window stays.
  - The "resource list changed" hint goes to every listener on the same copy of the Worker, whatever their company, because the SDK can't aim it at one user. It carries no data, and re-listing returns only the listener's own notes. Steps 11 and 15 send notifications per user.

## How to run, test and deploy

Run these from `step-04-auth/`:

```bash
npm install
cp .dev.vars.example .dev.vars   # then put a new random BETTER_AUTH_SECRET in .dev.vars
npm run db:migrate:local         # create Better Auth's tables in the local D1
npm run dev                      # http://localhost:8787/mcp (try it with the MCP Inspector)
npm run typecheck
npm test                         # 82 tests in the Workers runtime, including the full OAuth flow
```

Deploying (first time):

```bash
npm run db:migrate:remote                       # tables in the real D1
npx wrangler secret put BETTER_AUTH_SECRET      # a new random value, different from .dev.vars
npm run deploy
```

If the plugins change, regenerate the schema with `npm run auth:generate` (Better Auth's CLI, `npx auth generate`), then apply it again.

## Screenshots

- `claude-signin.png`: my server's own sign-in page, which opens when I connect the server from claude.ai.
- `claude-allow.png`: the consent page, naming claude.ai as where I'll be sent back to, before I allow access.
- `claude.png`: in claude.ai, saving and listing my notes, and `list_company_members` working because I'm the admin of my company.
- `claude-isolation.png`: a second Claude account connected to the same server lists its notes and gets "There are no notes yet": it can't see my first account's notes.
- `chatgpt.png`: in ChatGPT, the same note (`note_x36fm961cx0j`) listed and read. This proves both clients act as the same signed-in user and company: the note lives under one `org:<orgId>:user:<userId>` prefix, and each client only reaches it through a token for that user and company.

Defence video: https://example.com/replace-with-my-defence-video-link

## Reflection

- **What I learned:** With OAuth, the company and user come from a signed token, never from a tool argument, and the role is read from the member table on every request. Prefixing every KV key with the company and user means a second account on the same server sees "no notes yet". I also learned that the browser remembers my sign-in with a cookie, which is why ChatGPT didn't ask for my password again.
- **What was hard, and how I got past it:** Understanding where Better Auth and D1 live: Better Auth is a library inside my Worker and D1 is a database in my own Cloudflare account, so there was no separate sign-up. It was also confusing that a new Claude account didn't show my connector, until I understood that a connector is a per-account setting pointing at my one server.
- **What I will learn next on my own:** How Postgres (Neon) in step 5 stores business data with real tables and relations, and how row-level security keeps companies apart in the database itself.
