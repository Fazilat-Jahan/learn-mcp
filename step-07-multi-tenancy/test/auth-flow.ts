import { exports } from "cloudflare:workers";
import { expect } from "vitest";

// Runs the whole OAuth sign-in a person does when they add the connector in
// Claude or ChatGPT, against the real Worker, and returns the access token:
//
//   register client → /oauth2/authorize → /sign-in page → sign up
//   → /select-company page → choose a company → /consent page → allow
//   → redirect back with a code → /oauth2/token → access token
//
// Each step calls the same endpoints, with the same bodies, as our pages'
// JavaScript (src/auth/pages.ts), so a passing test means the pages' calls work.

export const ORIGIN = "http://localhost";
export const RESOURCE = `${ORIGIN}/mcp`;
const REDIRECT_URI = "https://client.example/callback";

let counter = 0;

// A different made-up client IP per user, so Better Auth's sign-up rate limit
// (keyed on the IP header Cloudflare sets) doesn't trip across test users.
const fakeIp = () => `203.0.113.${(counter++ % 250) + 1}`;

async function call(path: string, init: RequestInit & { ip: string; cookie?: string }): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Host", "localhost");
  headers.set("Origin", ORIGIN);
  headers.set("cf-connecting-ip", init.ip);
  if (init.cookie) headers.set("Cookie", init.cookie);
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers, redirect: "manual" }));
}

async function postJson<T>(path: string, body: unknown, ip: string, cookie?: string): Promise<{ data: T; response: Response }> {
  const response = await call(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
    ip,
    cookie,
  });
  const text = await response.text();
  // 200 OK, or 201 Created for a new client registration.
  expect(response.ok, `${path} answered ${response.status}: ${text}`).toBe(true);
  return { data: JSON.parse(text) as T, response };
}

// Registers a public test client through Dynamic Client Registration, the
// fallback path. (CIMD would need a real HTTPS document to fetch.)
let clientId: Promise<string> | undefined;
export function testClientId(): Promise<string> {
  clientId ??= (async () => {
    const { data } = await postJson<{ client_id: string }>(
      "/api/auth/oauth2/register",
      { client_name: "Vitest", redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none" },
      fakeIp(),
    );
    return data.client_id;
  })();
  return clientId;
}

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export interface Connection {
  token: string;
  // Also returned by the token endpoint: the OpenID ID token (because we ask
  // for `openid`) and a refresh token (because we ask for `offline_access`).
  idToken: string;
  refreshToken: string;
  userId: string;
  orgId: string;
  email: string;
}

export interface ConnectOptions {
  // Click "Deny" on the consent page instead of "Allow". connect() then
  // returns the URL the browser is sent back to, instead of tokens.
  deny?: boolean;
  // Pick the company from the user's list; defaults to their first company.
  chooseCompany?: (companies: { id: string; name: string }[]) => string;
  // Sign in to an existing account instead of creating one.
  existingAccount?: boolean;
}

const PASSWORD = "correct horse battery staple";

// Thrown by connect({ deny: true }) to hand the callback URL to the test.
export class DeniedConsent extends Error {
  constructor(readonly callback: URL) {
    super("consent denied");
  }
}

export async function connect(email: string, options: ConnectOptions = {}): Promise<Connection> {
  const ip = fakeIp();
  const client = await testClientId();

  // PKCE: the client proves at the token step that it started this flow.
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));

  // 1. The client sends the browser to /oauth2/authorize. Not signed in, so
  //    Better Auth redirects to our sign-in page with the signed request.
  const authorize = new URLSearchParams({
    response_type: "code",
    client_id: client,
    redirect_uri: REDIRECT_URI,
    scope: "openid profile email offline_access sales",
    state: "test-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
  });
  const start = await call(`/api/auth/oauth2/authorize?${authorize}`, { method: "GET", ip });
  const signInUrl = new URL(start.headers.get("Location") ?? "", ORIGIN);
  expect(signInUrl.pathname, await start.text()).toBe("/sign-in");

  // 2. The sign-in page posts the form with the signed request attached.
  const credentials = { email, password: PASSWORD, oauth_query: signInUrl.search.slice(1) };
  const signIn = options.existingAccount
    ? await postJson<{ url?: string }>("/api/auth/sign-in/email", credentials, ip)
    : await postJson<{ url?: string }>("/api/auth/sign-up/email", { ...credentials, name: email.split("@")[0] }, ip);
  const cookie = sessionCookie(signIn.response);
  const selectUrl = new URL(signIn.data.url ?? "", ORIGIN);
  expect(selectUrl.pathname).toBe("/select-company");

  // 3. The company page lists the user's companies, sets one active and continues.
  const list = await call("/api/auth/organization/list", { method: "GET", ip, cookie });
  const companies = (await list.json()) as { id: string; name: string }[];
  const orgId = options.chooseCompany ? options.chooseCompany(companies) : companies[0]!.id;
  await postJson("/api/auth/organization/set-active", { organizationId: orgId }, ip, cookie);
  const continued = await postJson<{ url?: string }>(
    "/api/auth/oauth2/continue",
    { postLogin: true, oauth_query: selectUrl.search.slice(1) },
    ip,
    cookie,
  );
  const consentUrl = new URL(continued.data.url ?? "", ORIGIN);
  expect(consentUrl.pathname).toBe("/consent");

  // 4. The consent page allows access; Better Auth redirects to the client.
  const consent = await postJson<{ url?: string }>(
    "/api/auth/oauth2/consent",
    { accept: !options.deny, oauth_query: consentUrl.search.slice(1) },
    ip,
    cookie,
  );
  const callback = new URL(consent.data.url ?? "");
  if (options.deny) throw new DeniedConsent(callback);
  expect(callback.origin + callback.pathname).toBe(REDIRECT_URI);
  const code = callback.searchParams.get("code");
  expect(code).toBeTruthy();

  // 5. The client swaps the code for tokens.
  const tokenResponse = await call("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      redirect_uri: REDIRECT_URI,
      client_id: client,
      code_verifier: verifier,
      resource: RESOURCE,
    }),
    ip,
  });
  const tokenText = await tokenResponse.text();
  expect(tokenResponse.status, tokenText).toBe(200);
  const tokens = JSON.parse(tokenText) as { access_token: string; id_token: string; refresh_token: string };

  const claims = decodeJwt(tokens.access_token);
  return {
    token: tokens.access_token,
    idToken: tokens.id_token,
    refreshToken: tokens.refresh_token,
    userId: String(claims.sub),
    orgId,
    email,
  };
}

// Swaps a refresh token for a new access token, as a client does silently when
// the old one expires. Returns the raw response so tests can check refusals.
export async function refresh(refreshToken: string): Promise<Response> {
  return call("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: await testClientId(),
      resource: RESOURCE,
    }),
    ip: fakeIp(),
  });
}

function sessionCookie(response: Response): string {
  // Keep only name=value of each cookie, the way a browser sends them back.
  return response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

// Reads a JWT's claims WITHOUT checking it: for test assertions only.
export function decodeJwt(token: string): Record<string, unknown> {
  const payload = token.split(".")[1] ?? "";
  return JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
}

// One signed-in user shared by the tests that just need *a* caller.
let defaultConnection: Promise<Connection> | undefined;
export function defaultUser(): Promise<Connection> {
  defaultConnection ??= connect(`default-${crypto.randomUUID().slice(0, 8)}@example.com`);
  return defaultConnection;
}
