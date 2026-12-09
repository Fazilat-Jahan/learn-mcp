import { env } from "cloudflare:workers";
import { createAuth } from "./auth";

// Builds Better Auth for THIS request. Never cache the instance in module
// scope, not even "once per isolate":
//
// A Better Auth instance holds promises it creates lazily on first use (its
// `$context`, which every endpoint awaits). If the instance is kept between
// requests, those promises belong to the request that first used it. The
// Workers runtime refuses to settle a promise in a request other than the one
// that created it, so every later request on that copy of the Worker fails
// with "This promise was created by a request that has since ended" and a
// 500. It only shows once deployed: a warm copy of the Worker serves many
// requests, while the tests drive every request from inside one test.
//
// Building it per request costs a little CPU (no I/O: it reads D1 only when
// an endpoint runs), and keeps the rule of book lesson 17.4: nothing about one
// request outlives it. The tenant context, the MCP server and this instance
// are all per request.
export function authForRequest(): ReturnType<typeof createAuth> {
  return createAuth({ database: env.AUTH_DB, baseURL: env.BETTER_AUTH_URL, secret: env.BETTER_AUTH_SECRET });
}
