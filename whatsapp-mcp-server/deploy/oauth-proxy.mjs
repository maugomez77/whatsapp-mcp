#!/usr/bin/env node
// OAuth 2.1 authorization server + MCP reverse proxy for the WhatsApp connector.
//
// Adapted from the DeepSeek connector stack; the upstream is the read-mostly
// WhatsApp HTTP MCP server, which never touches the WhatsApp bridge for reads.
//
// - Grok's web custom-connector flow: RFC 9728/8414 discovery, dynamic client
//   registration, authorization code + PKCE, refresh tokens.
// - Grok's desktop "Add MCP Server" form: pre-registered client ID/secret and
//   explicit authorize/token endpoints.
// - Static TUNNEL_BEARER_TOKEN stays valid for admin smoke tests (break-glass).
//
// No dependencies. Listens on 127.0.0.1 and proxies /mcp to TUNNEL_TARGET.

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const env = process.env;

const TUNNEL_DOMAIN = env.TUNNEL_DOMAIN || "";
const TUNNEL_TARGET = env.TUNNEL_TARGET || "127.0.0.1:3001";
const TUNNEL_PROXY_PORT = Number(env.TUNNEL_PROXY_PORT || "3002");
const STATIC_BEARER = env.TUNNEL_BEARER_TOKEN || "";

const OAUTH_SIGNING_SECRET = env.OAUTH_SIGNING_SECRET || "";
const OAUTH_CLIENT_ID = env.OAUTH_CLIENT_ID || "";
const OAUTH_CLIENT_SECRET = env.OAUTH_CLIENT_SECRET || "";
const CONSENT_PASSWORD = env.OAUTH_CONSENT_PASSWORD || STATIC_BEARER;
const REDIRECT_HOSTS = (env.OAUTH_REDIRECT_HOSTS || "grok.com,x.ai,x.com")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

function fail(message) {
  console.error(`[oauth-proxy] ${message}`);
  process.exit(1);
}

if (!TUNNEL_DOMAIN) fail("TUNNEL_DOMAIN is required");
if (!OAUTH_SIGNING_SECRET || OAUTH_SIGNING_SECRET.length < 32) {
  fail("OAUTH_SIGNING_SECRET must be at least 32 characters");
}
if (!OAUTH_CLIENT_ID || !OAUTH_CLIENT_SECRET) {
  fail("OAUTH_CLIENT_ID and OAUTH_CLIENT_SECRET are required");
}
if (!CONSENT_PASSWORD) fail("OAUTH_CONSENT_PASSWORD or TUNNEL_BEARER_TOKEN is required");

const ISSUER = (env.OAUTH_ISSUER || `https://${TUNNEL_DOMAIN}`).replace(/\/+$/, "");
const RESOURCE = `${ISSUER}/mcp`;
const [TARGET_HOST, TARGET_PORT_RAW] = TUNNEL_TARGET.split(":");
const TARGET_PORT = Number(TARGET_PORT_RAW || 3001);
const CLIENT_FILE = path.resolve(".oauth-clients.json");

const ACCESS_TTL = 3600;
const REFRESH_TTL = 30 * 24 * 3600;
const CODE_TTL = 300;

// --- crypto helpers ---------------------------------------------------------

const b64u = (value) => Buffer.from(value).toString("base64url");
const sha256 = (value) => crypto.createHash("sha256").update(value).digest();
const sha256hex = (value) => sha256(value).toString("hex");
const randomId = (bytes = 24) => crypto.randomBytes(bytes).toString("base64url");

function hmac(value) {
  return crypto.createHmac("sha256", OAUTH_SIGNING_SECRET).update(value).digest();
}

function signToken(payload) {
  const header = b64u(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64u(JSON.stringify(payload));
  return `${header}.${body}.${b64u(hmac(`${header}.${body}`))}`;
}

function verifyToken(token) {
  const parts = String(token).split(".");
  if (parts.length !== 3) return null;
  const [header, body, signature] = parts;
  const expected = b64u(hmac(`${header}.${body}`));
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof payload.exp !== "number" || payload.exp < Math.floor(Date.now() / 1000)) return null;
  return payload;
}

function safeEqual(a, b) {
  return crypto.timingSafeEqual(sha256(String(a)), sha256(String(b)));
}

function pkceMatches(verifier, challenge) {
  return safeEqual(b64u(sha256(verifier)), challenge);
}

// --- clients -----------------------------------------------------------------

function loadClients() {
  try {
    return JSON.parse(fs.readFileSync(CLIENT_FILE, "utf8"));
  } catch {
    return {};
  }
}

function saveClients(clients) {
  fs.writeFileSync(CLIENT_FILE, JSON.stringify(clients, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(CLIENT_FILE, 0o600);
  } catch {
    /* best effort */
  }
}

function getClient(clientId) {
  if (!clientId) return null;
  if (clientId === OAUTH_CLIENT_ID) {
    return {
      client_id: OAUTH_CLIENT_ID,
      name: "Grok (pre-registered)",
      static: true,
      token_endpoint_auth_method: "none",
    };
  }
  return loadClients()[clientId] || null;
}

function hostAllowed(hostname) {
  const host = hostname.toLowerCase();
  return REDIRECT_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

function redirectUriAllowed(uri) {
  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.protocol === "https:" && hostAllowed(parsed.hostname)) return true;
  if (
    (parsed.protocol === "http:" || parsed.protocol === "https:") &&
    ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname)
  ) {
    return true;
  }
  return false;
}

function clientRedirectAllowed(client, uri) {
  if (!uri) return false;
  if (client.static) return redirectUriAllowed(uri);
  return Array.isArray(client.redirect_uris) && client.redirect_uris.includes(uri);
}

function verifyClientSecret(client, secret) {
  if (client.static) {
    if (!secret) return true; // PKCE-only client
    return safeEqual(secret, OAUTH_CLIENT_SECRET);
  }
  if (!client.client_secret_sha256) return !secret;
  return Boolean(secret) && safeEqual(sha256hex(secret), client.client_secret_sha256);
}

// --- HTTP helpers ------------------------------------------------------------

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function sendHtml(res, status, html, extraHeaders = {}) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(html);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      default: return "&#39;";
    }
  });
}

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function clientIp(req) {
  return String(req.headers["cf-connecting-ip"] || req.socket.remoteAddress || "unknown");
}

// --- metadata ----------------------------------------------------------------

function authorizationServerMetadata() {
  return {
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/oauth/authorize`,
    token_endpoint: `${ISSUER}/oauth/token`,
    registration_endpoint: `${ISSUER}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: ["mcp"],
  };
}

function protectedResourceMetadata() {
  return {
    resource: RESOURCE,
    authorization_servers: [ISSUER],
    scopes_supported: ["mcp"],
    bearer_methods_supported: ["header"],
    resource_name: "WhatsApp MCP Server",
  };
}

// --- OAuth: dynamic client registration --------------------------------------

async function handleRegister(req, res) {
  let body;
  try {
    body = JSON.parse((await readBody(req)) || "{}");
  } catch {
    return sendJson(res, 400, { error: "invalid_client_metadata", error_description: "invalid JSON" });
  }

  const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
  if (redirectUris.length === 0 || redirectUris.some((uri) => typeof uri !== "string" || !redirectUriAllowed(uri))) {
    return sendJson(res, 400, {
      error: "invalid_redirect_uri",
      error_description: "redirect_uris must be https on an allowed host (or localhost)",
    });
  }

  const requestedMethod = body.token_endpoint_auth_method || "none";
  const method = ["none", "client_secret_post", "client_secret_basic"].includes(requestedMethod)
    ? requestedMethod
    : "none";
  const clientId = `mcp_${randomId(18)}`;
  const clientSecret = method === "none" ? null : randomId(32);

  const client = {
    client_id: clientId,
    client_name: typeof body.client_name === "string" ? body.client_name.slice(0, 100) : "Dynamic MCP client",
    redirect_uris: redirectUris,
    token_endpoint_auth_method: method,
    client_secret_sha256: clientSecret ? sha256hex(clientSecret) : null,
    client_id_issued_at: Math.floor(Date.now() / 1000),
  };

  const clients = loadClients();
  clients[clientId] = client;
  saveClients(clients);

  console.error(`[oauth-proxy] registered client ${clientId} redirects=${redirectUris.length}`);
  const response = {
    client_id: clientId,
    client_id_issued_at: client.client_id_issued_at,
    client_name: client.client_name,
    redirect_uris: redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: method,
    scope: "mcp",
  };
  if (clientSecret) response.client_secret = clientSecret;
  return sendJson(res, 201, response);
}

// --- OAuth: authorization endpoint -------------------------------------------

function validateAuthRequest(params) {
  const client = getClient(params.get("client_id") || "");
  if (!client) return { error: "unknown client_id" };
  if (params.get("response_type") !== "code") return { error: "response_type must be code" };

  const redirectUri = params.get("redirect_uri") || "";
  if (!clientRedirectAllowed(client, redirectUri)) {
    return { error: `redirect_uri not allowed: ${redirectUri}`, fatal: true };
  }

  const scope = (params.get("scope") || "mcp").split(/\s+/).filter(Boolean);
  if (scope.some((item) => !["mcp", "offline_access"].includes(item))) {
    return { error: `unsupported scope: ${scope.join(" ")}` };
  }

  const challenge = params.get("code_challenge") || "";
  const method = params.get("code_challenge_method") || "";
  if (challenge && method !== "S256") return { error: "code_challenge_method must be S256" };
  if (!challenge && !client.static) return { error: "PKCE code_challenge is required" };

  return {
    client,
    redirectUri,
    scope: scope.join(" ") || "mcp",
    challenge: challenge || null,
    state: params.get("state") || "",
  };
}

function renderAuthorizePage(params, client, error) {
  const hidden = ["response_type", "client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "scope"]
    .map((name) => {
      const value = params.get(name);
      return value ? `<input type="hidden" name="${name}" value="${escapeHtml(value)}">` : "";
    })
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize WhatsApp MCP</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
         background: #0b0d10; color: #e6e8eb;
         font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  main { width: min(440px, 92vw); padding: 28px; border: 1px solid #262a31;
         border-radius: 14px; background: #111419; }
  h1 { margin: 0 0 8px; font-size: 20px; }
  p { margin: 10px 0; color: #b6bcc6; }
  dl { display: grid; grid-template-columns: 90px 1fr; gap: 6px 12px;
       margin: 18px 0; font-size: 13px; }
  dt { color: #8b93a1; }
  dd { margin: 0; word-break: break-all; }
  label { display: block; margin: 18px 0 8px; font-size: 13px; color: #b6bcc6; }
  input[type=password] { width: 100%; box-sizing: border-box; padding: 10px 12px;
         border-radius: 8px; border: 1px solid #333a45; background: #0b0d10; color: #e6e8eb; }
  button { margin-top: 16px; width: 100%; padding: 11px; border: 0; border-radius: 8px;
           background: #2f6feb; color: white; font-weight: 600; cursor: pointer; }
  .err { color: #ff8e8e; }
  .hint { font-size: 12px; color: #7d8592; }
</style>
</head>
<body>
<main>
  <h1>Authorize WhatsApp MCP</h1>
  <p><strong>${escapeHtml(client.name || client.client_id)}</strong> wants to access your MCP server.</p>
  <dl>
    <dt>Client</dt><dd>${escapeHtml(client.client_id)}</dd>
    <dt>Redirect</dt><dd>${escapeHtml(params.get("redirect_uri") || "")}</dd>
    <dt>Scope</dt><dd>${escapeHtml(params.get("scope") || "mcp")}</dd>
  </dl>
  ${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
  <form method="post" action="/oauth/authorize">
    ${hidden}
    <label for="password">Admin token</label>
    <input id="password" type="password" name="password" autocomplete="current-password" autofocus required>
    <button type="submit">Authorize</button>
  </form>
  <p class="hint">Use TUNNEL_BEARER_TOKEN from .tunnel.env.</p>
</main>
</body>
</html>`;
}

const failedAuth = new Map();

function authThrottleKey(req) {
  return clientIp(req);
}

function authThrottled(key) {
  const entry = failedAuth.get(key);
  if (!entry) return false;
  if (Date.now() > entry.reset) {
    failedAuth.delete(key);
    return false;
  }
  return entry.count >= 10;
}

function noteAuthFailure(key) {
  const now = Date.now();
  const entry = failedAuth.get(key);
  if (!entry || now > entry.reset) {
    failedAuth.set(key, { count: 1, reset: now + 60_000 });
  } else {
    entry.count += 1;
  }
}

async function handleAuthorize(req, res) {
  const url = new URL(req.url, ISSUER);
  let params = url.searchParams;

  if (req.method === "POST") {
    const raw = await readBody(req);
    params = new URLSearchParams(raw);
    const throttleKey = authThrottleKey(req);
    if (authThrottled(throttleKey)) {
      return sendHtml(res, 429, "<h1>Too many attempts</h1><p>Try again in a minute.</p>");
    }

    const validated = validateAuthRequest(params);
    if (validated.error) {
      return sendHtml(res, 400, `<h1>Authorization error</h1><p>${escapeHtml(validated.error)}</p>`);
    }

    if (!safeEqual(params.get("password") || "", CONSENT_PASSWORD)) {
      noteAuthFailure(throttleKey);
      const client = validated.client;
      return sendHtml(res, 401, renderAuthorizePage(params, client, "Invalid admin token."));
    }
    failedAuth.delete(throttleKey);

    const now = Math.floor(Date.now() / 1000);
    const code = signToken({
      typ: "code",
      iss: ISSUER,
      client_id: validated.client.client_id,
      redirect_uri: validated.redirectUri,
      scope: validated.scope,
      code_challenge: validated.challenge,
      jti: randomId(12),
      iat: now,
      exp: now + CODE_TTL,
    });

    const location = new URL(validated.redirectUri);
    location.searchParams.set("code", code);
    if (validated.state) location.searchParams.set("state", validated.state);
    console.error(`[oauth-proxy] authorized client=${validated.client.client_id} redirect_host=${location.hostname}`);
    res.writeHead(302, { location: location.toString(), "cache-control": "no-store" });
    return res.end();
  }

  const validated = validateAuthRequest(params);
  if (validated.error) {
    const status = validated.fatal ? 400 : 400;
    return sendHtml(res, status, `<h1>Authorization error</h1><p>${escapeHtml(validated.error)}</p>`);
  }
  return sendHtml(res, 200, renderAuthorizePage(params, validated.client));
}

// --- OAuth: token endpoint ---------------------------------------------------

const usedCodes = new Map();

function pruneUsedCodes() {
  const now = Math.floor(Date.now() / 1000);
  for (const [jti, exp] of usedCodes) {
    if (exp < now) usedCodes.delete(jti);
  }
}

function issueTokens(clientId, scope, audience) {
  const now = Math.floor(Date.now() / 1000);
  const access = signToken({
    typ: "access",
    iss: ISSUER,
    aud: audience,
    sub: "grok",
    client_id: clientId,
    scope,
    jti: randomId(12),
    iat: now,
    exp: now + ACCESS_TTL,
  });
  const refresh = signToken({
    typ: "refresh",
    iss: ISSUER,
    aud: audience,
    sub: "grok",
    client_id: clientId,
    scope,
    jti: randomId(12),
    iat: now,
    exp: now + REFRESH_TTL,
  });
  return {
    access_token: access,
    token_type: "Bearer",
    expires_in: ACCESS_TTL,
    refresh_token: refresh,
    scope,
  };
}

function parseBasicAuth(header) {
  if (!header || !header.toLowerCase().startsWith("basic ")) return null;
  try {
    const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
    const index = decoded.indexOf(":");
    if (index < 0) return null;
    return {
      clientId: decodeURIComponent(decoded.slice(0, index)),
      clientSecret: decodeURIComponent(decoded.slice(index + 1)),
    };
  } catch {
    return null;
  }
}

async function handleToken(req, res) {
  let params;
  try {
    const raw = await readBody(req);
    if ((req.headers["content-type"] || "").includes("application/json")) {
      const json = JSON.parse(raw || "{}");
      params = new URLSearchParams(json);
    } else {
      params = new URLSearchParams(raw);
    }
  } catch {
    return sendJson(res, 400, { error: "invalid_request" });
  }

  const basic = parseBasicAuth(req.headers.authorization);
  const clientId = basic?.clientId || params.get("client_id") || "";
  const clientSecret = basic?.clientSecret || params.get("client_secret") || "";
  const client = getClient(clientId);
  if (!client) {
    return sendJson(res, 401, { error: "invalid_client" }, { "www-authenticate": 'Basic realm="oauth"' });
  }
  if (!verifyClientSecret(client, clientSecret)) {
    return sendJson(res, 401, { error: "invalid_client" }, { "www-authenticate": 'Basic realm="oauth"' });
  }

  const grantType = params.get("grant_type");
  const resource = params.get("resource") || RESOURCE;
  if (resource !== RESOURCE) {
    return sendJson(res, 400, { error: "invalid_target", error_description: "unknown resource" });
  }

  if (grantType === "authorization_code") {
    const code = verifyToken(params.get("code") || "");
    if (!code || code.typ !== "code") {
      return sendJson(res, 400, { error: "invalid_grant", error_description: "invalid or expired code" });
    }
    if (code.client_id !== clientId) {
      return sendJson(res, 400, { error: "invalid_grant", error_description: "client mismatch" });
    }
    if (params.get("redirect_uri") !== code.redirect_uri) {
      return sendJson(res, 400, { error: "invalid_grant", error_description: "redirect_uri mismatch" });
    }
    if (code.code_challenge) {
      const verifier = params.get("code_verifier") || "";
      if (!verifier || !pkceMatches(verifier, code.code_challenge)) {
        return sendJson(res, 400, { error: "invalid_grant", error_description: "PKCE verification failed" });
      }
    } else if (!client.static) {
      return sendJson(res, 400, { error: "invalid_grant", error_description: "PKCE required" });
    }

    pruneUsedCodes();
    if (usedCodes.has(code.jti)) {
      return sendJson(res, 400, { error: "invalid_grant", error_description: "code already used" });
    }
    usedCodes.set(code.jti, code.exp);

    console.error(`[oauth-proxy] token issued client=${clientId} grant=authorization_code`);
    return sendJson(res, 200, issueTokens(clientId, code.scope, resource));
  }

  if (grantType === "refresh_token") {
    const refresh = verifyToken(params.get("refresh_token") || "");
    if (!refresh || refresh.typ !== "refresh" || refresh.client_id !== clientId) {
      return sendJson(res, 400, { error: "invalid_grant", error_description: "invalid refresh token" });
    }
    console.error(`[oauth-proxy] token refreshed client=${clientId}`);
    return sendJson(res, 200, issueTokens(clientId, refresh.scope, resource));
  }

  return sendJson(res, 400, { error: "unsupported_grant_type" });
}

// --- MCP proxy ---------------------------------------------------------------

function unauthorized(res) {
  res.writeHead(401, {
    "www-authenticate": `Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/mcp", scope="mcp"`,
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify({ error: "unauthorized" }));
}

function verifyAccessToken(token) {
  const payload = verifyToken(token);
  if (!payload || payload.typ !== "access" || payload.aud !== RESOURCE) return null;
  return payload;
}

// Query log (2026-12-17): one JSON line per /mcp request in queries.log: time, client, HTTP method,
// JSON-RPC method and tool name, sizes, status, duration. Never the content of the question or the answer.
const QUERY_LOG = path.resolve("queries.log");
function logQuery(req, res, client) {
  const started = Date.now();
  const chunks = [];
  let bytes = 0;
  req.on("data", (c) => {
    bytes += c.length;
    if (bytes <= 65536) chunks.push(c);
  });
  res.on("finish", () => {
    let rpc = [];
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
      for (const m of Array.isArray(body) ? body : body ? [body] : []) {
        rpc.push(m.method === "tools/call" && m.params ? `tools/call:${m.params.name}` : m.method || "response");
      }
    } catch {
      rpc = bytes ? ["unparsed"] : [];
    }
    const line = {
      t: new Date().toISOString(), client, http: req.method, rpc,
      in_bytes: bytes, status: res.statusCode, ms: Date.now() - started,
    };
    fs.appendFile(QUERY_LOG, JSON.stringify(line) + "\n", () => {});
  });
}

function proxyMcp(req, res) {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": req.headers.origin || "*",
      "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
      "access-control-allow-headers":
        "Content-Type, Accept, Authorization, Mcp-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id, Last-Event-ID",
      "access-control-max-age": "600",
      vary: "Origin",
    });
    return res.end();
  }

  if (!["POST", "GET", "DELETE"].includes(req.method)) {
    res.writeHead(405, {
      allow: "POST, GET, DELETE, OPTIONS",
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    return res.end(JSON.stringify({ error: "method_not_allowed" }));
  }

  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
  if (!match) return unauthorized(res);
  const token = match[1].trim();
  const validStatic = Boolean(STATIC_BEARER) && safeEqual(token, STATIC_BEARER);
  const tokenPayload = validStatic ? null : verifyAccessToken(token);
  if (!validStatic && !tokenPayload) return unauthorized(res);
  logQuery(req, res, validStatic ? "static-bearer" : tokenPayload.client_id);

  const headers = { ...req.headers };
  delete headers.authorization;
  delete headers.host;
  delete headers["proxy-connection"];
  delete headers["keep-alive"];
  headers.host = `${TARGET_HOST}:${TARGET_PORT}`;
  const ip = clientIp(req);
  headers["x-forwarded-for"] = ip;
  headers["x-forwarded-proto"] = "https";
  headers["x-forwarded-host"] = req.headers.host || TUNNEL_DOMAIN;
  headers["x-real-ip"] = ip;

  const upstream = http.request(
    { host: TARGET_HOST, port: TARGET_PORT, method: req.method, path: req.url, headers },
    (upstreamRes) => {
      const responseHeaders = { ...upstreamRes.headers };
      delete responseHeaders.connection;
      delete responseHeaders["keep-alive"];
      delete responseHeaders["transfer-encoding"];
      delete responseHeaders.upgrade;
      res.writeHead(upstreamRes.statusCode || 502, responseHeaders);
      upstreamRes.pipe(res);
      upstreamRes.on("error", () => res.destroy());
    },
  );

  upstream.on("error", (error) => {
    console.error(`[oauth-proxy] upstream error: ${error.message}`);
    if (!res.headersSent) {
      sendJson(res, 502, { error: "bad_gateway" });
    } else {
      res.destroy();
    }
  });
  req.on("aborted", () => upstream.destroy());
  res.on("close", () => {
    if (!res.writableEnded) upstream.destroy();
  });
  req.pipe(upstream);
}

// --- router ------------------------------------------------------------------

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, ISSUER).pathname;

  if (pathname.startsWith("/.well-known/oauth-protected-resource")) {
    return sendJson(res, 200, protectedResourceMetadata(), { "access-control-allow-origin": "*" });
  }
  if (
    pathname === "/.well-known/oauth-authorization-server" ||
    pathname === "/.well-known/openid-configuration"
  ) {
    return sendJson(res, 200, authorizationServerMetadata(), { "access-control-allow-origin": "*" });
  }
  if (pathname === "/oauth/register" && req.method === "POST") {
    handleRegister(req, res).catch(() => sendJson(res, 500, { error: "server_error" }));
    return;
  }
  if (pathname === "/oauth/authorize") {
    handleAuthorize(req, res).catch(() => sendJson(res, 500, { error: "server_error" }));
    return;
  }
  if (pathname === "/oauth/token" && req.method === "POST") {
    handleToken(req, res).catch(() => sendJson(res, 500, { error: "server_error" }));
    return;
  }
  if (pathname === "/mcp") {
    proxyMcp(req, res);
    return;
  }
  if (pathname === "/healthz") {
    return sendJson(res, 200, { ok: true });
  }

  res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
  res.end("not found");
});

server.requestTimeout = 0;
server.headersTimeout = 65_000;
server.keepAliveTimeout = 65_000;

server.listen(TUNNEL_PROXY_PORT, "127.0.0.1", () => {
  console.error(`[oauth-proxy] listening on 127.0.0.1:${TUNNEL_PROXY_PORT}`);
  console.error(`[oauth-proxy] issuer=${ISSUER} resource=${RESOURCE}`);
  console.error(`[oauth-proxy] oauth authorize=${ISSUER}/oauth/authorize token=${ISSUER}/oauth/token`);
});
