/**
 * The small pages of the sign-in flow, served by this Worker (plus /accept-invitation, at the end).
 *
 * 1. /login           Sign in or create an account (email and password).
 * 2. /select-company  Only if the user belongs to more than one company: pick the one
 *                     this connection (Claude or ChatGPT) will act for.
 * 3. /consent         Allow or deny the app's access.
 *
 * Each page receives a SIGNED copy of the OAuth request in its query string
 * (`oauth_query`). The page sends it back to Better Auth unchanged, and Better Auth
 * checks the signature, so a page can't be used to change which app or redirect URL
 * the user is approving. Pages use plain HTML and a little JavaScript: no framework.
 */

const STYLE = `
  :root { color-scheme: light dark; --bg:#f7f7f5; --card:#fff; --text:#1d1d1b; --muted:#666; --accent:#1f6feb; --border:#ddd; }
  @media (prefers-color-scheme: dark) { :root { --bg:#151515; --card:#202020; --text:#eee; --muted:#aaa; --accent:#4c8dff; --border:#333; } }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:var(--bg); color:var(--text);
         font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; padding:16px; }
  main { width:100%; max-width:380px; background:var(--card); border:1px solid var(--border); border-radius:12px; padding:24px; }
  h1 { font-size:1.25rem; margin:0 0 4px; } p { color:var(--muted); margin:0 0 16px; }
  label { display:block; font-size:.9rem; margin:12px 0 4px; }
  input { width:100%; padding:10px; border:1px solid var(--border); border-radius:8px; background:transparent; color:inherit; font:inherit; }
  button { width:100%; margin-top:16px; padding:10px; border:0; border-radius:8px; background:var(--accent); color:#fff; font:inherit; cursor:pointer; }
  button.secondary { background:transparent; color:var(--text); border:1px solid var(--border); }
  .error { color:#d1242f; min-height:1.5em; margin-top:12px; font-size:.9rem; }
  .row { display:flex; gap:8px; } .row button { flex:1; }
  ul { list-style:none; padding:0; margin:0; } li button { text-align:left; background:transparent; color:var(--text); border:1px solid var(--border); }
  a { color:var(--accent); }
`;

/** Shared helpers for the pages: post JSON to Better Auth and follow its redirect. */
const SCRIPT_HELPERS = `
  const oauthQuery = location.search.slice(1);
  const errorBox = document.getElementById("error");
  async function post(path, body) {
    const res = await fetch("/api/auth" + path, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ ...body, oauth_query: oauthQuery }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error_description || data.error || "Something went wrong (" + res.status + ").");
    return data;
  }
  function follow(data) {
    if (data && data.url) { location.href = data.url; return true; }
    return false;
  }
  function showError(e) { errorBox.textContent = e.message || String(e); }
`;

/** A value as a JavaScript literal that is safe inside <script> (no "</script>" breakout). */
function js(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

function page(title: string, body: string, script: string): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><style>${STYLE}</style></head>
<body><main>${body}<div id="error" class="error" role="alert"></div></main>
<script>${SCRIPT_HELPERS}${script}</script></body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // The pages run only their own inline script and talk only to this origin.
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

export function loginPage(): Response {
  return page(
    "Sign in to Stockroom",
    `<h1>Sign in to Stockroom</h1>
     <p>to connect your Stockroom Inventory to your AI assistant.</p>
     <form id="form">
       <div id="name-row" hidden><label for="name">Your name</label><input id="name" autocomplete="name"></div>
       <label for="email">Email</label><input id="email" type="email" autocomplete="email" required>
       <label for="password">Password</label><input id="password" type="password" autocomplete="current-password" minlength="10" required>
       <button id="submit" type="submit">Sign in</button>
     </form>
     <button id="toggle" class="secondary" type="button">New here? Create an account</button>`,
    `
    let creating = false;
    document.getElementById("toggle").onclick = () => {
      creating = !creating;
      document.getElementById("name-row").hidden = !creating;
      document.getElementById("name").required = creating;
      document.getElementById("submit").textContent = creating ? "Create account" : "Sign in";
      document.getElementById("toggle").textContent = creating ? "Have an account? Sign in" : "New here? Create an account";
    };
    document.getElementById("form").onsubmit = async (event) => {
      event.preventDefault();
      errorBox.textContent = "";
      const email = document.getElementById("email").value.trim();
      const password = document.getElementById("password").value;
      try {
        const data = creating
          ? await post("/sign-up/email", { name: document.getElementById("name").value.trim(), email, password })
          : await post("/sign-in/email", { email, password });
        if (!follow(data)) errorBox.textContent = "Signed in. You can close this window and return to your AI assistant.";
      } catch (e) { showError(e); }
    };`,
  );
}

export function selectCompanyPage(): Response {
  return page(
    "Choose a company",
    `<h1>Choose a company</h1>
     <p>Your AI assistant will work with this company's data only.</p>
     <ul id="list"><li>Loading…</li></ul>`,
    `
    (async () => {
      try {
        const res = await fetch("/api/auth/organization/list", { credentials: "same-origin", headers: { accept: "application/json" } });
        if (!res.ok) throw new Error("Could not load your companies (" + res.status + "). Sign in again.");
        const companies = await res.json();
        const list = document.getElementById("list");
        list.textContent = "";
        for (const company of companies) {
          const item = document.createElement("li");
          const button = document.createElement("button");
          button.type = "button";
          button.textContent = company.name;
          button.onclick = async () => {
            try {
              await post("/organization/set-active", { organizationId: company.id });
              follow(await post("/oauth2/continue", { postLogin: true }));
            } catch (e) { showError(e); }
          };
          item.append(button);
          list.append(item);
        }
      } catch (e) { showError(e); }
    })();`,
  );
}

export function consentPage(url: URL): Response {
  const clientId = url.searchParams.get("client_id") ?? "an app";
  const scopes = (url.searchParams.get("scope") ?? "").split(" ").filter(Boolean);
  // Shown as text only (textContent below), so a crafted client_id can't inject HTML.
  return page(
    "Allow access?",
    `<h1>Allow access?</h1>
     <p id="who"></p>
     <ul id="scopes"></ul>
     <div class="row">
       <button id="deny" class="secondary" type="button">Deny</button>
       <button id="allow" type="button">Allow</button>
     </div>`,
    `
    const clientId = ${js(clientId)};
    const scopes = ${js(scopes)};
    const describe = { openid: "Know who you are", profile: "See your name", email: "See your email address",
      offline_access: "Stay connected until you disconnect it", inventory: "Read and update your company's Stockroom Inventory" };
    let name = clientId;
    try { name = new URL(clientId).hostname; } catch {}
    document.getElementById("who").textContent = name + " wants to:";
    for (const scope of scopes) {
      const li = document.createElement("li");
      li.textContent = "• " + (describe[scope] || scope);
      document.getElementById("scopes").append(li);
    }
    async function answer(accept) {
      try { follow(await post("/oauth2/consent", { accept })); } catch (e) { showError(e); }
    }
    document.getElementById("allow").onclick = () => answer(true);
    document.getElementById("deny").onclick = () => answer(false);`,
  );
}

/**
 * /accept-invitation?id=...  (step 7)
 *
 * An admin's invite_member tool returns this link. The invitee signs in (or creates an
 * account) here with the invited email, then accepts. Better Auth's own accept endpoint
 * does the checks: the invitation is pending and not expired, the signed-in email matches
 * it, and that email is VERIFIED (requireEmailVerificationOnInvitation). The server sends
 * no email, so an operator verifies an address by hand (TENANCY.md, "Limits").
 *
 * This page doesn't use the OAuth helpers' post(): there is no oauth_query here.
 */
export function acceptInvitationPage(): Response {
  return page(
    "Join a company on Stockroom",
    `<h1>Join a company</h1>
     <p>Sign in with the email address the invitation was sent to, then accept.</p>
     <form id="form">
       <div id="name-row" hidden><label for="name">Your name</label><input id="name" autocomplete="name"></div>
       <label for="email">Email</label><input id="email" type="email" autocomplete="email" required>
       <label for="password">Password</label><input id="password" type="password" autocomplete="current-password" minlength="10" required>
       <button id="submit" type="submit">Sign in and accept</button>
     </form>
     <button id="toggle" class="secondary" type="button">No account yet? Create one</button>`,
    `
    const invitationId = new URLSearchParams(location.search).get("id") || "";
    async function send(path, body) {
      const res = await fetch("/api/auth" + path, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || data.error || "Something went wrong (" + res.status + ").");
      return data;
    }
    let creating = false;
    document.getElementById("toggle").onclick = () => {
      creating = !creating;
      document.getElementById("name-row").hidden = !creating;
      document.getElementById("name").required = creating;
      document.getElementById("submit").textContent = creating ? "Create account and accept" : "Sign in and accept";
    };
    document.getElementById("form").onsubmit = async (event) => {
      event.preventDefault();
      errorBox.textContent = "";
      if (!invitationId) { errorBox.textContent = "This link has no invitation in it. Ask the admin for the link again."; return; }
      const email = document.getElementById("email").value.trim();
      const password = document.getElementById("password").value;
      try {
        if (creating) await send("/sign-up/email", { name: document.getElementById("name").value.trim(), email, password });
        else await send("/sign-in/email", { email, password });
        await send("/organization/accept-invitation", { invitationId });
        document.getElementById("form").hidden = true;
        document.getElementById("toggle").hidden = true;
        errorBox.style.color = "inherit";
        errorBox.textContent = "You've joined the company. In Claude or ChatGPT, disconnect and reconnect Stockroom, then choose this company on the sign-in page.";
      } catch (e) { showError(e); }
    };`,
  );
}
