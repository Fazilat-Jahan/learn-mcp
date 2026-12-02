# Step 00: Readiness Check Notes

## Setup

- **Fork:** `Fazilat-Jahan/learn-mcp` (`origin`), with `panaversity/learn-mcp` as `upstream`
- **How I work:** the Claude Code CLI (`claude` in the repo root, on WSL), the fallback the README allows, because I'm not using a Claude project. The "never commit or push" rule went in my first message.

## Tool versions

| Tool | Version |
| --- | --- |
| node | v24.23.0 |
| npm | 11.16.0 |
| git | 2.43.0 |
| wrangler | 4.170.0 |

## Results

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes: committed, tagged step-00-done and pushed from the terminal (WSL) | Nothing needed |
| 2. The terminal | Yes: passed after upgrading Node from v24.18.0 to v24.23.0 | Nothing needed: upgraded Node with nvm and retested |
| 3. Reading TypeScript | Yes: answered all three questions correctly | Nothing needed |
| 4. HTTP, JSON and APIs | Yes: 200, `application/json; charset=utf-8`, `"main"`, 404 | Nothing needed |
| 5. SQL basics | Yes: `Karachi Foods \| 500`. `WHERE` runs before `GROUP BY`. `customers.id` is the primary key and `orders.customer_id` the foreign key | Nothing needed |
| 6. Keeping secrets safe | Yes: found `.dev.vars`, `.dev.vars.*` and `!.dev.vars.example` in `.gitignore`. `.dev.vars` locally, `wrangler secret put NEON_URL` in production, and rotate a leaked key first | Nothing needed |
| 7. Working with Claude | Yes (CLI fallback): switched from auto to default mode and used plan mode, refused one command, ran `/build-mcp-server` (answer: a remote MCP server over Streamable HTTP, with no files edited), checked `/permissions` and `/mcp`, and found no commits I didn't make | Nothing needed |

## Least access

- Deny rules added in `/permissions`: `Bash(git commit:*)`, `Bash(git push:*)` and `Bash(git tag:*)`.
- The Google Drive, Google Sheets, Claude Docs and Vercel connectors are turned off for this project.
- Not signed in to Cloudflare or Neon yet (that comes in Steps 01 and 05).

## Reflection

- **What I learned:** An environment variable set with `export` only lives in that terminal session, and real secrets go in `.dev.vars` (git-ignored) locally and `wrangler secret put` in production; a leaked key must be rotated first. I also learned that `WHERE` runs before `GROUP BY`, and that a "never commit" rule only becomes a real boundary when it is a deny rule in Claude's permissions, not just a line in a prompt.
- **What was hard, and how I got past it:** Working on WSL under `/mnt/c`, Git showed every course file as modified even though I hadn't changed anything; I fixed it with `core.autocrlf input` and a clean reset until `git status` was clean. Wrangler failed silently until I reinstalled it, and Claude's shell kept using an old Node (v24.18.0) until I set the nvm default to v24.23.0 and restarted it.
- **What I will learn next on my own:** How a remote MCP server works over Streamable HTTP on Cloudflare Workers, and how to read and question the plans Claude proposes before I approve them, so I can explain and defend my own code.