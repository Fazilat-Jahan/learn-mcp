import { classifyHost } from "@better-auth/core/utils/host";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

// The network call behind Client ID Metadata Documents (CIMD).
//
// With CIMD, an AI app's client_id IS a URL, such as
// https://claude.ai/oauth/mcp-oauth-client-metadata, and our auth server
// fetches that URL to learn the app's name and allowed redirect URIs. That
// means a stranger chooses a URL and our server fetches it: the classic setup
// for server-side request forgery (SSRF). So the fetch is fenced in:
//
// - HTTPS only, GET or HEAD only.
// - No IP-address hosts that point inside a network (127.0.0.1, 10.x, ::1 and
//   so on). A Worker's fetch goes out through Cloudflare's network, which
//   can't reach your private network anyway, but we refuse such URLs up front
//   rather than rely on that.
// - Redirects are refused, never followed: a document at one URL must not
//   send us somewhere else. 304 Not Modified is NOT a redirect: Better Auth
//   revalidates a cached document with If-None-Match and expects a 304 back.
// - A time limit, so a slow server can't hold the sign-in open.
// - (Size: Better Auth's CIMD plugin itself stops reading a document past
//   5 KB, so a huge response can't exhaust the Worker's memory.)
//
// Better Auth ships a Node.js transport (@better-auth/cimd/node) that also pins
// DNS; it uses node:https sockets, which Workers don't offer, so this is the
// Workers equivalent its docs ask for.

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const TIMEOUT_MS = 5_000;

export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);

  if (url.protocol !== "https:") throw new TypeError("client metadata documents must use HTTPS");
  if (request.method !== "GET" && request.method !== "HEAD") {
    throw new TypeError("client metadata documents are fetched with GET or HEAD only");
  }
  // Refuses localhost, private and link-local IPs, cloud metadata names and
  // other special-use hosts; ordinary domain names count as "public".
  if (classifyHost(url.hostname).kind !== "public") {
    throw new TypeError("client metadata host must be a public address");
  }

  // Combine the caller's abort signal (if any) with our own time limit.
  const signals = [AbortSignal.timeout(TIMEOUT_MS)];
  if (init?.signal) signals.push(init.signal);

  const response = await fetch(url, {
    method: request.method,
    headers: request.headers,
    redirect: "manual",
    signal: AbortSignal.any(signals),
  });

  if (REDIRECT_STATUSES.has(response.status)) {
    // Drain the body so the connection is released, then refuse.
    await response.body?.cancel();
    throw new TypeError(`client metadata document answered with a redirect (${response.status}); redirects are not followed`);
  }
  return response;
};
