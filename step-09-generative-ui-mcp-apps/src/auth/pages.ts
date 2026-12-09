// The three small pages a person sees while connecting the server from Claude
// or ChatGPT. Better Auth runs the OAuth flow; it only needs somewhere to send
// the browser when a human has to do something:
//
//   1. /sign-in         sign in, or create an account (email and password)
//   2. /select-company  choose which company this connection is for
//   3. /consent         allow the AI app to read your sales data
//
// and one page outside the OAuth flow:
//
//   4. /accept-invitation?id=…  sign in (or create the account) and accept an
//      invitation an admin made with the invite_member tool. Better Auth's own
//      endpoint checks the signed-in email matches the invitation and is
//      verified (TENANCY.md, "Known limits").
//
// Better Auth sends the browser to each page with the OAuth request, signed,
// in the query string. Each page passes it back unchanged as `oauth_query`, so
// Better Auth knows which request to continue and can tell it wasn't altered.
// Each call answers { redirect: true, url } with the next page (or, at the end,
// the AI app's callback with the authorization code), and the page goes there.
//
// The pages put nothing from the URL or the server into the HTML: every value
// is set with textContent at run time, so there is nowhere to inject markup.
// A per-response nonce in the Content-Security-Policy allows only our own
// inline script to run.

type PageName = "sign-in" | "select-company" | "consent" | "accept-invitation";

export const PAGE_PATHS: Record<string, PageName> = {
  "/sign-in": "sign-in",
  "/select-company": "select-company",
  "/consent": "consent",
  "/accept-invitation": "accept-invitation",
};

const STYLE = `
  body { font-family: system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.4rem; } label { display: block; margin: .8rem 0 .2rem; }
  input { width: 100%; padding: .5rem; box-sizing: border-box; font-size: 1rem; }
  button { margin-top: 1rem; padding: .6rem 1rem; font-size: 1rem; cursor: pointer; }
  .secondary { background: none; border: none; color: #0969da; padding: 0; text-decoration: underline; }
  .error { color: #cf222e; min-height: 1.2em; } .muted { color: #59636e; font-size: .9rem; }
  ul { padding-left: 1.2rem; } li { margin: .3rem 0; }
  @media (prefers-color-scheme: dark) { body { background: #0d1117; color: #e6edf3; } .muted { color: #9198a1; } }
`;

// Shared by every page: post JSON to the auth API with the signed OAuth request
// attached, then follow the redirect Better Auth answers with.
const COMMON_SCRIPT = `
  const oauthQuery = location.search.slice(1);
  const errorBox = document.getElementById("error");
  function showError(message) { errorBox.textContent = message; }
  async function callAuth(path, body) {
    const response = await fetch("/api/auth" + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ ...body, oauth_query: oauthQuery }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || data.error_description || "Something went wrong (" + response.status + ").");
    return data;
  }
  function follow(data) {
    if (data && data.url) { location.href = data.url; return true; }
    return false;
  }
`;

// The accept page has no OAuth request to carry, so it uses its own small
// fetch helper instead of callAuth (which attaches oauth_query).
const ACCEPT_INVITATION = {
  title: "Join a company",
  html: `
      <h1>Join a company on Stockroom sales</h1>
      <p class="muted">An admin invited you. Sign in with the email address the invitation was sent to, then accept it.</p>
      <form id="form" hidden>
        <label for="email">Email</label><input id="email" type="email" autocomplete="email" required>
        <label for="password">Password (at least 10 characters)</label><input id="password" type="password" autocomplete="current-password" minlength="10" required>
        <button id="signin" type="submit">Sign in</button>
        <button id="signup" type="button" class="secondary">No account yet? Create one with this email</button>
      </form>
      <div id="signed-in" hidden>
        <p>Signed in as <strong id="who"></strong>.</p>
        <button id="accept" type="button">Accept the invitation</button>
      </div>
      <p id="done" hidden>You're in. Now connect (or disconnect and reconnect) the server in Claude or ChatGPT and choose this company on the company page.</p>
      <p class="error" id="error" role="alert"></p>`,
  script: `
      const $ = (id) => document.getElementById(id);
      const invitationId = new URLSearchParams(location.search).get("id") || "";
      async function post(path, body) {
        const response = await fetch("/api/auth" + path, {
          method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify(body),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.message || "Something went wrong (" + response.status + ").");
        return data;
      }
      function signedIn(email) { $("form").hidden = true; $("who").textContent = email; $("signed-in").hidden = false; }
      async function signIn(create) {
        showError("");
        const email = $("email").value, password = $("password").value;
        try {
          const data = create ? await post("/sign-up/email", { name: email, email, password }) : await post("/sign-in/email", { email, password });
          signedIn(data.user ? data.user.email : email);
        } catch (error) { showError(error.message); }
      }
      $("form").addEventListener("submit", (event) => { event.preventDefault(); signIn(false); });
      $("signup").addEventListener("click", () => signIn(true));
      $("accept").addEventListener("click", async () => {
        showError("");
        try {
          await post("/organization/accept-invitation", { invitationId });
          $("signed-in").hidden = true; $("done").hidden = false;
        } catch (error) { showError(error.message); }
      });
      (async () => {
        if (!/^[A-Za-z0-9_-]{8,64}$/.test(invitationId)) { showError("This link has no valid invitation in it. Ask your admin for a new one."); return; }
        const response = await fetch("/api/auth/get-session", { credentials: "same-origin" });
        const session = response.ok ? await response.json().catch(() => null) : null;
        if (session && session.user) signedIn(session.user.email); else $("form").hidden = false;
      })();`,
};
const BODIES: Record<PageName, { title: string; html: string; script: string }> = {
  "sign-in": {
    title: "Sign in",
    html: `
      <h1 id="heading">Sign in to Stockroom sales</h1>
      <p class="muted">An AI app wants to read your company's sales data. Sign in to continue.</p>
      <form id="form">
        <div id="name-row" hidden><label for="name">Your name</label><input id="name" autocomplete="name" maxlength="100"></div>
        <label for="email">Email</label><input id="email" type="email" autocomplete="email" required>
        <label for="password">Password (at least 10 characters)</label><input id="password" type="password" autocomplete="current-password" minlength="10" required>
        <button id="submit" type="submit">Sign in</button>
      </form>
      <p class="error" id="error" role="alert"></p>
      <p><button class="secondary" id="toggle" type="button">New here? Create an account</button></p>`,
    script: `
      let signingUp = false;
      const $ = (id) => document.getElementById(id);
      $("toggle").addEventListener("click", () => {
        signingUp = !signingUp;
        $("name-row").hidden = !signingUp;
        $("heading").textContent = signingUp ? "Create your account" : "Sign in to Stockroom sales";
        $("submit").textContent = signingUp ? "Create account" : "Sign in";
        $("toggle").textContent = signingUp ? "Already have an account? Sign in" : "New here? Create an account";
        $("password").autocomplete = signingUp ? "new-password" : "current-password";
      });
      $("form").addEventListener("submit", async (event) => {
        event.preventDefault();
        showError("");
        const email = $("email").value, password = $("password").value;
        try {
          const data = signingUp
            ? await callAuth("/sign-up/email", { name: $("name").value || email, email, password })
            : await callAuth("/sign-in/email", { email, password });
          if (!follow(data)) showError("Signed in, but the AI app's request has expired. Start connecting again from the app.");
        } catch (error) { showError(error.message); }
      });`,
  },

  "select-company": {
    title: "Choose a company",
    html: `
      <h1>Choose a company</h1>
      <p class="muted">The AI app will work with this company's data until you reconnect.</p>
      <ul id="companies"><li class="muted">Loading your companies…</li></ul>
      <p class="error" id="error" role="alert"></p>`,
    script: `
      const list = document.getElementById("companies");
      async function choose(organizationId) {
        showError("");
        try {
          // Make it the session's active company, then continue the OAuth flow.
          const setActive = await fetch("/api/auth/organization/set-active", {
            method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin",
            body: JSON.stringify({ organizationId }),
          });
          if (!setActive.ok) throw new Error("Couldn't select that company.");
          const data = await callAuth("/oauth2/continue", { postLogin: true });
          if (!follow(data)) showError("The AI app's request has expired. Start connecting again from the app.");
        } catch (error) { showError(error.message); }
      }
      (async () => {
        const response = await fetch("/api/auth/organization/list", { credentials: "same-origin" });
        const companies = response.ok ? await response.json() : [];
        list.replaceChildren();
        if (companies.length === 0) { showError("You don't belong to any company yet."); return; }
        for (const company of companies) {
          const item = document.createElement("li");
          const button = document.createElement("button");
          button.type = "button";
          button.textContent = company.name;
          button.addEventListener("click", () => choose(company.id));
          item.append(button);
          list.append(item);
        }
      })();`,
  },

  consent: {
    title: "Allow access",
    html: `
      <h1>Allow access to your sales data?</h1>
      <p><strong id="client"></strong> is asking to:</p>
      <ul id="scopes"></ul>
      <p class="muted">If you allow it, you'll be sent back to <strong id="redirect"></strong>. Only allow apps you started connecting yourself.</p>
      <p class="muted">You can disconnect it at any time from the app's connector settings.</p>
      <button id="allow" type="button">Allow</button>
      <button id="deny" type="button" class="secondary">Deny</button>
      <p class="error" id="error" role="alert"></p>`,
    script: `
      const params = new URLSearchParams(oauthQuery);
      // The client_id is either a URL (CIMD: show its host) or a registered ID.
      const clientId = params.get("client_id") || "An app";
      let clientName = clientId;
      try { clientName = new URL(clientId).host; } catch {}
      document.getElementById("client").textContent = clientName;
      // Where the code goes if you allow. Anyone can register a client through
      // Dynamic Client Registration with any name, so the redirect host is the
      // honest clue: claude.ai or chatgpt.com, not a stranger's site. Better
      // Auth signed this query, so it is the redirect URI it will really use.
      let redirectHost = "an unknown address";
      try { redirectHost = new URL(params.get("redirect_uri") || "").host || redirectHost; } catch {}
      document.getElementById("redirect").textContent = redirectHost;
      const labels = {
        sales: "Read the sales data of the company you chose",
        openid: "Know who you are", profile: "See your name", email: "See your email address",
        offline_access: "Stay connected without asking you to sign in again",
      };
      const scopeList = document.getElementById("scopes");
      for (const scope of (params.get("scope") || "").split(" ").filter(Boolean)) {
        const item = document.createElement("li");
        item.textContent = labels[scope] || scope;
        scopeList.append(item);
      }
      async function answer(accept) {
        showError("");
        try {
          const data = await callAuth("/oauth2/consent", { accept });
          if (!follow(data)) showError("The AI app's request has expired. Start connecting again from the app.");
        } catch (error) { showError(error.message); }
      }
      document.getElementById("allow").addEventListener("click", () => answer(true));
      document.getElementById("deny").addEventListener("click", () => answer(false));`,
  },

  "accept-invitation": ACCEPT_INVITATION,
};


export function renderPage(name: PageName): Response {
  const page = BODIES[name];
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${page.title} · Stockroom sales</title><style nonce="${nonce}">${STYLE}</style></head>
<body>${page.html}
<script nonce="${nonce}">${COMMON_SCRIPT}${page.script}</script></body></html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      // Never cache: the page is tied to one sign-in attempt.
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
