import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createAuth, ORG_CLAIM } from "../src/auth/auth";
import { fetchClientMetadataResource } from "../src/auth/cimd-fetch";
import { connect, ORIGIN, RESOURCE, type Connection } from "./auth-flow";
import { asUser, mcpRequest } from "./mcp-client";

// Prompt 8's security review, as tests: token validation, the CIMD fetcher,
// redirect URIs and secret handling.

const DOC = "https://client.example/oauth/client.json";

describe("CIMD fetcher", () => {
  afterEach(() => vi.restoreAllMocks());

  // Stands in for the network: answers every fetch with this status.
  function answerWith(status: number) {
    return vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(status === 200 ? '{"client_name":"x"}' : null, {
        status,
        headers: status >= 300 && status < 400 && status !== 304 ? { Location: "https://elsewhere.example/doc" } : {},
      }),
    );
  }

  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status} redirect instead of following it`, async () => {
      answerWith(status);
      await expect(fetchClientMetadataResource(DOC)).rejects.toThrow(/redirect/);
    });
  }

  it("lets 304 Not Modified through, for Better Auth's If-None-Match revalidation", async () => {
    const fetchSpy = answerWith(304);
    const response = await fetchClientMetadataResource(DOC, { headers: { "If-None-Match": '"v1"' } });
    expect(response.status).toBe(304);
    // The validator reached the network, so the 304 is a real answer to it.
    const sent = fetchSpy.mock.calls[0]?.[1]?.headers as Headers;
    expect(sent.get("If-None-Match")).toBe('"v1"');
  });

  it("returns a normal 200 document, fetched with redirects set to manual", async () => {
    const fetchSpy = answerWith(200);
    const response = await fetchClientMetadataResource(DOC);
    expect(response.status).toBe(200);
    expect(fetchSpy.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });

  const refusedUrls = [
    "http://client.example/doc.json", // not HTTPS
    "https://127.0.0.1/doc.json", // loopback
    "https://localhost/doc.json",
    "https://10.0.0.5/doc.json", // private network
    "https://169.254.169.254/latest/meta-data", // cloud metadata IP
    "https://metadata.google.internal/doc.json", // cloud metadata name
    "https://[::1]/doc.json",
  ];
  for (const url of refusedUrls) {
    it(`refuses ${url} without fetching it`, async () => {
      const fetchSpy = answerWith(200);
      await expect(fetchClientMetadataResource(url)).rejects.toThrow();
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  }

  it("refuses anything but GET or HEAD", async () => {
    const fetchSpy = answerWith(200);
    await expect(fetchClientMetadataResource(DOC, { method: "POST", body: "x" })).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("secret handling", () => {
  it("refuses to start with a missing or short BETTER_AUTH_SECRET", () => {
    for (const secret of ["", "short", "x".repeat(31)]) {
      expect(() => createAuth({ database: env.AUTH_DB, baseURL: ORIGIN, secret })).toThrow(/at least 32/);
    }
  });

  it("never sends the secret or a token back in an error", async () => {
    const response = await asUser("not-a-token")(mcpRequest(1, "tools/list", {}));
    const text = await response.text();
    expect(text).not.toContain(env.BETTER_AUTH_SECRET);
    expect(text).not.toContain("not-a-token");
  });
});

describe("token validation", () => {
  // Tokens signed with OUR OWN keys, so only the claim being tested is wrong.
  // That proves /mcp checks each claim, not just the signature.
  const auth = createAuth({ database: env.AUTH_DB, baseURL: ORIGIN, secret: env.BETTER_AUTH_SECRET });
  let user: Connection;

  beforeAll(async () => {
    user = await connect("token-checks@example.com");
  });

  async function mint(overrides: Record<string, unknown>): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const payload: Record<string, unknown> = {
      iss: `${ORIGIN}/api/auth`,
      sub: user.userId,
      aud: RESOURCE,
      azp: "test-client",
      scope: "sales",
      iat: now,
      exp: now + 300,
      [ORG_CLAIM]: user.orgId,
      ...overrides,
    };
    for (const [key, value] of Object.entries(payload)) if (value === undefined) delete payload[key];
    const { token } = await auth.api.signJWT({ body: { payload } });
    return token;
  }

  async function status(token: string): Promise<number> {
    const response = await asUser(token)(mcpRequest(1, "tools/list", {}));
    await response.text();
    return response.status;
  }

  it("accepts a correctly minted token (the control case)", async () => {
    expect(await status(await mint({}))).toBe(200);
  });

  it("rejects a token issued for another server (wrong audience)", async () => {
    expect(await status(await mint({ aud: "https://other-server.example/mcp" }))).toBe(401);
  });

  it("rejects an expired token", async () => {
    const past = Math.floor(Date.now() / 1000) - 3600;
    expect(await status(await mint({ iat: past - 300, exp: past }))).toBe(401);
  });

  it("rejects a token from another issuer", async () => {
    expect(await status(await mint({ iss: "https://evil.example" }))).toBe(401);
  });

  it("rejects a token without the client (azp) claim", async () => {
    expect(await status(await mint({ azp: undefined }))).toBe(401);
  });

  it("rejects a token whose signature was tampered with", async () => {
    const token = await mint({});
    const [header, payload] = token.split(".");
    // Same header and payload, someone else's signature.
    const forged = `${header}.${payload}.${btoa("forged-signature").replace(/=+$/, "")}`;
    expect(await status(forged)).toBe(401);
  });

  it("rejects a token that names a company the user doesn't belong to", async () => {
    const other = await connect("token-checks-other@example.com");
    expect(await status(await mint({ [ORG_CLAIM]: other.orgId }))).toBe(403);
  });
});

describe("redirect URIs", () => {
  const register = async (redirectUri: string) => {
    const response = await exports.default.fetch(
      new Request(`${ORIGIN}/api/auth/oauth2/register`, {
        method: "POST",
        headers: { Host: "localhost", Origin: ORIGIN, "Content-Type": "application/json", "cf-connecting-ip": "198.51.100.7" },
        body: JSON.stringify({ client_name: "Redirect test", redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
      }),
    );
    return { status: response.status, body: (await response.json()) as { client_id?: string } };
  };

  it("refuses an authorization request whose redirect URI wasn't registered", async () => {
    const { body } = await register("https://client.example/callback");
    const query = new URLSearchParams({
      response_type: "code",
      client_id: body.client_id!,
      redirect_uri: "https://attacker.example/steal",
      scope: "sales",
      state: "s",
      code_challenge: "abcabcabcabcabcabcabcabcabcabcabcabcabcabca",
      code_challenge_method: "S256",
      resource: RESOURCE,
    });
    const response = await exports.default.fetch(
      new Request(`${ORIGIN}/api/auth/oauth2/authorize?${query}`, { headers: { Host: "localhost" }, redirect: "manual" }),
    );
    await response.text();
    // Never a redirect to the attacker's address: an error page on our side.
    const location = response.headers.get("Location") ?? "";
    expect(location).not.toContain("attacker.example");
    expect(location).toContain("invalid_redirect");
  });

  it("refuses to register a redirect URI that isn't http(s), such as javascript:", async () => {
    const { status } = await register("javascript:alert(1)");
    expect(status).toBe(400);
  });
});
