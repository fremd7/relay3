/**
 * Claude Code Desktop → Anthropic Messages protocol → TokenRouter (fixed model, native Anthropic endpoint)
 *
 * Single-file, catch-all Vercel Function for the Node.js runtime (NOT Edge: Edge is capped at 4.5 MB bodies).
 * It MUST live at api/gateway.js: vercel.json `functions` and the rewrite destination both point there.
 * vercel.json rewrites every path to this file, and the handler routes on the normalized pathname.
 *
 * No secrets live in Vercel and no .env file is needed:
 *   1. ACCESS GATE       Every request (any path, any method) must carry the custom header
 *                        ACCESS_HEADER_NAME: ACCESS_HEADER_VALUE (section 1). Claude Code Desktop sends it via
 *                        "Custom inference headers". Anything else gets 403 before routing or body parsing.
 *   2. TOKENROUTER KEY   The TokenRouter API key typed as "Gateway API key" in Claude Code Desktop arrives as
 *                        `Authorization: Bearer <key>` (or `x-api-key`) and is forwarded to TokenRouter as the
 *                        upstream credential. It is never stored, logged or echoed back.
 *
 * URL mapping (Gateway base URL in Claude Code = https://<your-domain>/api):
 *   Claude Code appends /v1/messages -> this function receives /api/v1/messages
 *   -> forwarded to https://api.tokenrouter.com/v1/messages  (TokenRouter's native Anthropic-compatible
 *      endpoint; the fixed model is served there, so Anthropic Messages in/out need no protocol translation)
 *   GET /api/v1/models and GET /api/v1/models/{id} are answered locally and never reach TokenRouter.
 *
 * TokenRouter specifics:
 *   - Auth: `Authorization: Bearer <key>`; keys are created in the TokenRouter console (tokenrouter.com).
 *   - Model ids are namespaced (e.g. anthropic/claude-sonnet-4.6, deepseek/deepseek-v4.1-flash-1017-free).
 *     FIXED.MODEL pins one id and every inference request is rewritten to it.
 *   - anthropic-version defaults to 2023-06-01 when the client omitted it (TokenRouter's examples always send it).
 *   - No session header is required, and Claude Code's identity headers (x-claude-code-*) are stripped rather
 *     than forwarded to the third-party upstream.
 *   - Background requests (Claude Code's fast classifier checks) send no `thinking` field, and on an Anthropic
 *     endpoint that omission may let the model reason by default, slowing those calls. The gateway therefore
 *     injects `thinking: {"type":"disabled"}` whenever the client omitted it; explicit thinking passes
 *     untouched. Delete INJECTED_THINKING (section 1) if the fixed model rejects the field.
 *
 * Optional environment variable:
 *   MAX_REQUEST_BYTES   request-body cap (default 4 MiB, hard ceiling 20 MiB).
 *                       Vercel itself rejects bodies > 4.5 MB unless the project also sets
 *                       VERCEL_SUPPORT_LARGE_REQUEST_BODY=1 (public beta, up to 20 MiB).
 *
 * The model catalog (Fable, Sonnet, Opus) is static and never mentions the real model or provider.
 */

import { createHash, timingSafeEqual } from "node:crypto";

/* ═══════════════════════════ 1. FIXED CONFIGURATION ═══════════════════════════
 * Model, User-Agent and upstream destination live here and nowhere else.
 * None of these can be influenced by client headers, query, body or path.        */

const FIXED = Object.freeze({
  UPSTREAM_ORIGIN: "https://api.tokenrouter.com",
  UPSTREAM_MESSAGES_PATH: "/v1/messages",
  // Free DeepSeek variant from TokenRouter's catalog (zero price, quota_type 0). Its public listing
  // advertises openai/openai-response endpoints rather than anthropic-compatible; if /v1/messages
  // rejects it, point this at an anthropic-compatible model (e.g. anthropic/claude-sonnet-4.6).
  MODEL: "deepseek/deepseek-v4.1-flash-1017-free",
  USER_AGENT: "claude-cli/2.1.332 (external, cli)",
});

// Access gate. Hard-coded on purpose (no .env). Enter the same name and value in Claude Code Desktop under
// Custom inference headers. To rotate: change the value here, redeploy, then update Claude Code.
// Keep this repository private: anyone who can read this file can read the value.
const ACCESS_HEADER_NAME = "x-relay-access"; // must be lowercase
const ACCESS_HEADER_VALUE = "e31f67f04b03402c3d89beb7d620194caa1dfe6d42a0b53eaea4fed04649f6bf";

// Optional upstream app-attribution headers. Empty on purpose: keep this deployment unattributed.
// If you add any, use fixed values only.
const UPSTREAM_APP_HEADERS = Object.freeze({});

// Root-level provider-routing/observability extensions that are not part of the Anthropic protocol.
// They are removed from client bodies so old or foreign clients cannot smuggle non-Anthropic fields
// into the request body. None of them exist in the Anthropic Messages schema.
const STRIPPED_BODY_FIELDS = Object.freeze([
  "models", "route", "preset", "plugins", "transforms", "user", "session_id", "trace", "debug",
]);

// Claude Code puts a device/account/session identifier in metadata.user_id. It would be forwarded to
// the upstream (and on to the model provider), so it is dropped by default; other metadata keys are kept, and an
// emptied `metadata` object is removed. Set to false to forward it untouched.
const DROP_METADATA_USER_ID = true;

// Anthropic protocol version sent when the client omitted the header (TokenRouter's own examples always
// include it, and the Anthropic protocol requires it).
const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";

// Injected only when the client sent no `thinking` field (Claude Code's background classifier calls).
// An explicit opt-out keeps those calls fast instead of letting the upstream reason by default.
// Delete this constant and the assignment in rewriteBody if the fixed model rejects the field.
const INJECTED_THINKING = Object.freeze({ type: "disabled" });

// The Gateway base URL in Claude Code is https://<domain>/api, so requests arrive as /api/v1/...
// The prefix is stripped before routing. It is optional: /v1/... without it routes the same way.
const ROUTE_PREFIX = "/api";

// Query parameters that may be forwarded to /api/v1/messages (name → value must match VALUE_RE).
const FORWARDED_QUERY_PARAMS = new Set(["beta"]);
const QUERY_VALUE_RE = /^[A-Za-z0-9_.,-]{1,64}$/;

// ── Simulated Anthropic model catalog (GET /v1/models, GET /v1/models/{id}) ─────────────────────
// Claude Code Desktop only accepts Anthropic-looking model IDs, so the gateway advertises the latest
// Fable / Sonnet / Opus and answers locally. Every inference request is still rewritten to
// FIXED.MODEL no matter which of these IDs the client sends. Nothing here may name the real model,
// the upstream or the provider. Newest release first, like the real Models API.
//
// Identity fields (id, display_name, created_at, line, token limits) mirror Anthropic's published
// values. `capabilities` is deliberately limited to what this gateway can actually serve, so the
// client does not send features the fixed upstream model may reject (effort, context management,
// server tools, batches, PDF, structured outputs). To change that, edit CAPABILITIES below.
const deepFreeze = (obj) => {
  for (const value of Object.values(obj)) if (value && typeof value === "object") deepFreeze(value);
  return Object.freeze(obj);
};
const YES = { supported: true };
const NO = { supported: false };
const CAPABILITIES = {
  batch: NO,
  citations: NO,
  code_execution: NO,
  context_management: { clear_thinking_20251015: NO, clear_tool_uses_20250919: NO, compact_20260112: NO, supported: false },
  effort: { high: NO, low: NO, max: NO, medium: NO, supported: false, xhigh: NO },
  image_input: YES,
  pdf_input: NO,
  server_tools: { code_execution: NO, supported: false, web_search: NO },
  structured_outputs: NO,
  thinking: { supported: true, types: { adaptive: YES, between_tools: NO, disabled: NO, enabled: NO } },
};

const MODEL_CATALOG = deepFreeze(
  [
    { id: "claude-fable-5-2", display_name: "Claude Fable 5.2", line: "fable", created_at: "2026-11-09T00:00:00Z" },
    { id: "claude-sonnet-5-5", display_name: "Claude Sonnet 5.5", line: "sonnet", created_at: "2026-09-28T00:00:00Z" },
    { id: "claude-opus-5-5", display_name: "Claude Opus 5.5", line: "opus", created_at: "2026-09-22T00:00:00Z" },
  ].map((m) => ({
    type: "model",
    id: m.id,
    display_name: m.display_name,
    created_at: m.created_at,
    lifecycle: "active",
    deprecated_at: null,
    retires_at: null,
    line: m.line,
    max_input_tokens: 1_000_000, // matches the upstream model's real context window
    max_tokens: 128_000, // well below the upstream model's real output cap
    capabilities: structuredClone(CAPABILITIES),
  })),
);

// Serialized once at load: immutable strings, zero per-request work, nothing shared that could be mutated.
const MODEL_LIST_JSON = JSON.stringify({
  data: MODEL_CATALOG,
  has_more: false,
  first_id: MODEL_CATALOG[0].id,
  last_id: MODEL_CATALOG[MODEL_CATALOG.length - 1].id,
});
const MODEL_JSON_BY_ID = new Map(MODEL_CATALOG.map((m) => [m.id, JSON.stringify(m)]));
const MODELS_PATH = "/v1/models";

const LIMITS = Object.freeze({
  DEFAULT_MAX_REQUEST_BYTES: 4 * 1024 * 1024,
  ABSOLUTE_MAX_REQUEST_BYTES: 20 * 1024 * 1024,
  // Time allowed until the upstream sends response headers. Cleared afterwards, so streaming is never
  // truncated by this value. Keep below vercel.json maxDuration (300 s).
  UPSTREAM_START_TIMEOUT_MS: 280_000,
});

/* ═══════════════════════════ 2. HEADER POLICY ═══════════════════════════
 * Outbound request headers are BUILT from an allowlist, not copied. The deny lists take precedence
 * and exist so a future edit to the allowlist cannot accidentally leak identity or infrastructure data. */

// Content negotiation plus the two protocol headers, verbatim. No `anthropic-` prefix rule on purpose:
// that prefix also covers identity headers such as anthropic-workspace-id.
const FORWARD_REQUEST_EXACT = new Set(["accept", "anthropic-version", "anthropic-beta"]);
const FORWARD_REQUEST_PREFIXES = [];

const DENY_REQUEST_EXACT = new Set([
  "authorization", "x-api-key", "cookie", "forwarded", "via", "referer", "origin", "accept-language",
  "x-real-ip", "true-client-ip", "x-client-ip", "x-request-id", "x-correlation-id", "x-amzn-trace-id",
  "traceparent", "tracestate", "x-session-id", "host", "content-length", "connection", "keep-alive",
  "transfer-encoding", "upgrade", "te", "trailer", "proxy-authorization", "proxy-connection",
]);
const DENY_REQUEST_PREFIXES = [
  "x-forwarded-", "x-vercel-", "cf-", "sec-ch-", "sec-fetch-", "x-claude-code-", "x-stainless-", "x-geo-",
];

const FORWARD_RESPONSE_EXACT = new Set(["content-type", "retry-after", "retry-after-ms", "x-should-retry"]);
const FORWARD_RESPONSE_PREFIXES = ["anthropic-ratelimit-"]; // includes anthropic-ratelimit-unified-*

/* ═══════════════════════════ 3. ERRORS & LOGGING ═══════════════════════════ */

class GatewayError extends Error {
  constructor(status, type, message, { headers = {}, note } = {}) {
    super(message);
    this.status = status;
    this.type = type; // Anthropic error type
    this.headers = headers;
    this.note = note; // operator-only log hint, never sent to the client
  }
}

const SAFE_HEADERS = Object.freeze({
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
});

function errorResponse(status, type, message, requestId, extraHeaders = {}) {
  return new Response(
    JSON.stringify({ type: "error", error: { type, message }, request_id: requestId }),
    {
      status,
      headers: {
        ...SAFE_HEADERS,
        "content-type": "application/json; charset=utf-8",
        "x-gateway-request-id": requestId,
        ...extraHeaders,
      },
    },
  );
}

/** Sanitized operational log: ids, route, status, timing. Never bodies, prompts, headers or secrets. */
function log(entry) {
  try {
    console.log(JSON.stringify(entry));
  } catch {
    /* logging must never break a request */
  }
}

/* ═══════════════════════════ 4. ACCESS GATE & API KEY ═══════════════════════════ */

const sha256 = (value) => createHash("sha256").update(value, "utf8").digest();
const safeEqual = (a, b) => timingSafeEqual(sha256(a), sha256(b)); // equal-length digests → constant time

/** First check on EVERY request, before routing, body parsing or any upstream work. */
function requireAccessHeader(headers) {
  if (!safeEqual(headers.get(ACCESS_HEADER_NAME) ?? "", ACCESS_HEADER_VALUE)) {
    throw new GatewayError(403, "permission_error", "Forbidden.", { note: "access header missing or invalid" });
  }
}

const UPSTREAM_KEY_RE = /^[\x21-\x7E]{8,512}$/; // visible ASCII only, so it is always a valid header value

/**
 * The TokenRouter API key is whatever Claude Code sends as the Gateway API key: `Authorization: Bearer <key>`
 * (ANTHROPIC_AUTH_TOKEN style) or `x-api-key: <key>` (ANTHROPIC_API_KEY style). Bearer wins if both exist.
 * The gateway does not validate it: TokenRouter does, and a rejection is reported as a 401 (see relayResponse).
 */
function extractUpstreamKey(headers) {
  const bearer = /^Bearer\s+(\S+)$/i.exec((headers.get("authorization") ?? "").trim());
  const key = bearer ? bearer[1] : (headers.get("x-api-key") ?? "").trim();
  if (!UPSTREAM_KEY_RE.test(key)) {
    throw new GatewayError(401, "authentication_error", "Missing API key. Enter your TokenRouter API key as the Gateway API key in Claude Code.", {
      note: "no usable api key from client",
    });
  }
  return key;
}

function getMaxRequestBytes() {
  const requested = Number.parseInt(process.env.MAX_REQUEST_BYTES ?? "", 10);
  return Number.isFinite(requested) && requested > 0
    ? Math.min(requested, LIMITS.ABSOLUTE_MAX_REQUEST_BYTES)
    : LIMITS.DEFAULT_MAX_REQUEST_BYTES;
}

/* ═══════════════════════════ 5. ROUTING ═══════════════════════════ */

function normalizePath(pathname) {
  let path = pathname.replace(/\/{2,}/g, "/");
  if (path.length > 1) path = path.replace(/\/+$/, "");
  if (path === ROUTE_PREFIX || path.startsWith(`${ROUTE_PREFIX}/`)) path = path.slice(ROUTE_PREFIX.length) || "/";
  return path;
}

// Only these predefined routes exist. The client path is never used to build the upstream URL.
const MODEL_ROUTE = { name: "model", methods: ["GET"], handler: handleModel };

const ROUTES = new Map([
  ["/v1/messages", { name: "messages", methods: ["POST"], handler: handleMessages }],
  ["/v1/messages/count_tokens", { name: "count_tokens", methods: ["POST"], handler: handleCountTokens }],
  [MODELS_PATH, { name: "models", methods: ["GET"], handler: handleModels }],
  ["/hello", { name: "warmup", methods: ["HEAD"], handler: handleWarmup }], // /api/hello once the prefix is stripped
]);

/* ═══════════════════════════ 6. ENDPOINT HANDLERS ═══════════════════════════ */

function handleWarmup() {
  // Best-effort connection-warming probe: bodyless, no upstream call, no diagnostics.
  return new Response(null, { status: 200, headers: SAFE_HEADERS });
}

function handleCountTokens() {
  // Gateway policy: token counting is not proxied. Claude Code treats the endpoint as optional and
  // falls back to a character-based estimate when it is absent.
  throw new GatewayError(404, "not_found_error", "Token counting is not supported by this gateway.");
}

function jsonResponse(json, requestId) {
  return new Response(json, {
    status: 200,
    headers: {
      ...SAFE_HEADERS,
      "content-type": "application/json; charset=utf-8",
      "x-gateway-request-id": requestId,
    },
  });
}

// Answered locally; the query string (limit, after_id, ...) is ignored and never forwarded anywhere.
// The whole catalog is three entries, so there is always exactly one page.
function handleModels(ctx) {
  return jsonResponse(MODEL_LIST_JSON, ctx.requestId);
}

function handleModel(ctx) {
  const json = MODEL_JSON_BY_ID.get(ctx.path.slice(MODELS_PATH.length + 1));
  if (json === undefined) throw new GatewayError(404, "not_found_error", "Model not found.");
  return jsonResponse(json, ctx.requestId);
}

async function handleMessages(ctx) {
  const { request, url } = ctx;

  const upstreamKey = extractUpstreamKey(request.headers);
  requireJsonContentType(request.headers);
  const rawBody = await readBodyLimited(request, getMaxRequestBytes());
  const body = parseJsonObject(rawBody);
  if (!Array.isArray(body.messages)) {
    throw new GatewayError(400, "invalid_request_error", "`messages` must be an array.");
  }

  const upstream = await callUpstream({
    url: buildUpstreamUrl(url),
    headers: buildUpstreamHeaders(request.headers, upstreamKey),
    body: JSON.stringify(rewriteBody(body)),
    clientSignal: request.signal,
  });
  return relayResponse(upstream, ctx.requestId);
}

/* ═══════════════════════════ 7. REQUEST VALIDATION & REWRITING ═══════════════════════════ */

function requireJsonContentType(headers) {
  if (!/^application\/json(\s*;|$)/i.test(headers.get("content-type") ?? "")) {
    throw new GatewayError(415, "invalid_request_error", "Content-Type must be application/json.");
  }
  const encoding = (headers.get("content-encoding") ?? "").trim().toLowerCase();
  if (encoding && encoding !== "identity") {
    throw new GatewayError(415, "invalid_request_error", "Compressed request bodies are not supported.");
  }
}

function tooLarge(limit) {
  return new GatewayError(413, "request_too_large", `Request body exceeds the gateway limit of ${limit} bytes.`);
}

async function readBodyLimited(request, limit) {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) throw tooLarge(limit);
  if (!request.body) return "";

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw tooLarge(limit);
    }
    chunks.push(value);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new GatewayError(400, "invalid_request_error", "Request body is not valid UTF-8.");
  }
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function parseJsonObject(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new GatewayError(400, "invalid_request_error", "Request body is not valid JSON.");
  }
  if (!isPlainObject(parsed)) {
    throw new GatewayError(400, "invalid_request_error", "Request body must be a JSON object.");
  }
  return parsed;
}

/**
 * The only mandatory mutations: root `model`, the missing-`thinking` default, and the removals
 * (non-Anthropic fields listed in STRIPPED_BODY_FIELDS, the OpenRouter-only `provider` object,
 * metadata.user_id). Everything else (system, messages, tools, thinking, cache_control,
 * context_management, unknown future fields…) is passed through untouched.
 */
function rewriteBody(body) {
  for (const field of STRIPPED_BODY_FIELDS) delete body[field];
  delete body.provider; // OpenRouter-only field; not part of the Anthropic protocol
  if (DROP_METADATA_USER_ID && isPlainObject(body.metadata)) {
    delete body.metadata.user_id;
    if (Object.keys(body.metadata).length === 0) delete body.metadata;
  }
  // Anthropic endpoints may reason by default when `thinking` is missing, which slows Claude Code's
  // background classifier calls (they send no thinking block). Opting out explicitly keeps them
  // fast; a client-supplied `thinking` (adaptive/enabled/…) passes through verbatim.
  if (body.thinking == null) body.thinking = { ...INJECTED_THINKING };
  body.model = FIXED.MODEL;
  return body;
}

/* ═══════════════════════════ 8. UPSTREAM COMMUNICATION ═══════════════════════════ */

function buildUpstreamUrl(incomingUrl) {
  const target = new URL(FIXED.UPSTREAM_MESSAGES_PATH, FIXED.UPSTREAM_ORIGIN); // host/path fixed in code
  for (const [key, value] of incomingUrl.searchParams) {
    if (FORWARDED_QUERY_PARAMS.has(key) && QUERY_VALUE_RE.test(value)) target.searchParams.append(key, value);
  }
  return target;
}

// Outbound headers come from the allowlist in section 2. TokenRouter needs no session id, and Claude
// Code's identity headers (x-claude-code-*, including x-claude-code-session-id) must not leak to the
// third-party upstream, so none of them are forwarded or invented here.
function isForwardableRequestHeader(name) {
  if (name === ACCESS_HEADER_NAME || DENY_REQUEST_EXACT.has(name) || DENY_REQUEST_PREFIXES.some((p) => name.startsWith(p))) return false;
  return FORWARD_REQUEST_EXACT.has(name) || FORWARD_REQUEST_PREFIXES.some((p) => name.startsWith(p));
}

function buildUpstreamHeaders(incoming, upstreamKey) {
  const out = new Headers();
  for (const [name, value] of incoming) {
    if (isForwardableRequestHeader(name)) out.set(name, value); // anthropic-beta kept verbatim
  }
  out.set("content-type", "application/json");
  if (!out.has("accept")) out.set("accept", "application/json");
  if (!(out.get("anthropic-version") ?? "").trim()) out.set("anthropic-version", DEFAULT_ANTHROPIC_VERSION);
  out.set("user-agent", FIXED.USER_AGENT);
  for (const [name, value] of Object.entries(UPSTREAM_APP_HEADERS)) out.set(name, value);
  out.set("authorization", `Bearer ${upstreamKey}`); // set last: nothing client-side or app-side can override it
  return out;
}

async function callUpstream({ url, headers, body, clientSignal }) {
  const startTimeout = new AbortController();
  const timer = setTimeout(() => startTimeout.abort(), LIMITS.UPSTREAM_START_TIMEOUT_MS);
  const signals = [startTimeout.signal];
  if (clientSignal) signals.push(clientSignal);

  try {
    return await fetch(url, {
      method: "POST",
      headers,
      body,
      redirect: "manual", // a redirect must never carry the upstream key to another host
      cache: "no-store",
      signal: AbortSignal.any(signals), // client disconnect cancels the upstream request/stream
    });
  } catch (err) {
    if (clientSignal?.aborted) throw err; // client went away; handled by the top-level catch
    if (startTimeout.signal.aborted) {
      throw new GatewayError(504, "timeout_error", "Upstream did not respond in time.", { note: "upstream start timeout" });
    }
    throw new GatewayError(502, "api_error", "Could not reach the upstream service.", {
      note: `upstream fetch failed: ${err?.name ?? "Error"}${err?.cause?.code ? `/${err.cause.code}` : ""}`,
    });
  } finally {
    clearTimeout(timer); // headers received (or failed): from here the body streams with no gateway timeout
  }
}

/* ═══════════════════════════ 9. RESPONSE RELAY ═══════════════════════════ */

function normalizeRetryAfter(value) {
  if (/^\d+$/.test(value)) return value; // Claude Code expects integer seconds, not an HTTP date
  const when = Date.parse(value);
  return Number.isNaN(when) ? null : String(Math.max(0, Math.ceil((when - Date.now()) / 1000)));
}

function filterResponseHeaders(upstreamHeaders) {
  const out = new Headers();
  for (const [name, value] of upstreamHeaders) {
    if (!FORWARD_RESPONSE_EXACT.has(name) && !FORWARD_RESPONSE_PREFIXES.some((p) => name.startsWith(p))) continue;
    if (name === "retry-after") {
      const seconds = normalizeRetryAfter(value);
      if (seconds !== null) out.set(name, seconds);
    } else {
      out.set(name, value);
    }
  }
  return out;
}

async function discard(upstream) {
  try {
    await upstream.body?.cancel();
  } catch {
    /* ignore */
  }
}

// Only Anthropic-shaped payloads may reach Claude Code. Anything else (an HTML edge/CDN error page,
// an unexpected content type) is replaced with a JSON error below so it can never be parsed as a
// valid JSON body or SSE stream.
const RELAYABLE_CONTENT_TYPE = /^(?:application\/json|text\/event-stream)\b/i;

function anthropicErrorTypeForStatus(status) {
  switch (status) {
    case 400: return "invalid_request_error";
    case 401: return "authentication_error";
    case 403: return "permission_error";
    case 404: return "not_found_error";
    case 413: return "request_too_large";
    case 429: return "rate_limit_error";
    case 504: return "timeout_error";
    case 529: return "overloaded_error";
    default: return "api_error";
  }
}

async function relayResponse(upstream, requestId) {
  if (upstream.status >= 300 && upstream.status < 400) {
    await discard(upstream);
    throw new GatewayError(502, "api_error", "Unexpected upstream redirect.", { note: "upstream redirect blocked" });
  }
  if (upstream.status === 401) {
    // The key is the user's own (Gateway API key in Claude Code), so a rejection IS a client auth problem.
    // Answer with an Anthropic-shaped 401 so Claude Code reports an invalid key instead of a gateway fault.
    await discard(upstream);
    throw new GatewayError(401, "authentication_error", "TokenRouter rejected the API key. Check the Gateway API key in Claude Code.", {
      note: "upstream returned 401",
    });
  }

  const headers = filterResponseHeaders(upstream.headers);
  const bodyless = upstream.status === 204 || upstream.status === 205;
  const contentType = upstream.headers.get("content-type") ?? "";
  if (!bodyless && !RELAYABLE_CONTENT_TYPE.test(contentType)) {
    await discard(upstream);
    const status = upstream.status >= 400 && upstream.status <= 599 ? upstream.status : 502;
    headers.delete("content-type"); // the gateway's JSON error must keep its own content type
    throw new GatewayError(status, anthropicErrorTypeForStatus(status), "Upstream returned an unexpected response.", {
      headers: Object.fromEntries(headers), // keep normalized retry-after / ratelimit headers
      note: `upstream content-type not relayable (status ${upstream.status})`,
    });
  }

  const isEventStream = /^text\/event-stream/i.test(headers.get("content-type") ?? "");
  headers.set("cache-control", isEventStream ? "no-store, no-transform" : "no-store");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-gateway-request-id", requestId);

  // Status and body (JSON, SSE, or upstream error JSON) pass through as a live stream: no buffering,
  // no event parsing, no reordering. Interrupted streams surface to the client as an aborted connection.
  return new Response(bodyless ? null : upstream.body, { status: upstream.status, headers });
}

/* ═══════════════════════════ 10. ENTRY POINT ═══════════════════════════ */

async function dispatch(ctx) {
  const { request, url } = ctx;

  // 1. Access gate: nothing else (routing, 404/405, body parsing, upstream) runs without the custom header.
  requireAccessHeader(request.headers);

  // 2. Routing.
  const path = normalizePath(url.pathname);
  ctx.path = path;
  const route = ROUTES.get(path) ?? (path.startsWith(`${MODELS_PATH}/`) ? MODEL_ROUTE : undefined);
  ctx.routeName = route?.name ?? "unknown";

  if (!route) throw new GatewayError(404, "not_found_error", "Not found.");
  if (!route.methods.includes(request.method)) {
    throw new GatewayError(405, "invalid_request_error", "Method not allowed.", { headers: { allow: route.methods.join(", ") } });
  }
  return route.handler(ctx);
}

async function handleRequest(request) {
  const started = Date.now();
  const ctx = { request, url: new URL(request.url), requestId: crypto.randomUUID(), routeName: "unknown" };
  let response;
  let note;

  try {
    response = await dispatch(ctx);
  } catch (err) {
    if (err instanceof GatewayError) {
      note = err.note;
      response = errorResponse(err.status, err.type, err.message, ctx.requestId, err.headers);
    } else if (request.signal?.aborted) {
      note = "client aborted";
      response = new Response(null, { status: 499 });
    } else {
      note = `unhandled ${err?.name ?? "Error"}`; // name only: messages can embed request fragments
      response = errorResponse(500, "api_error", "Internal gateway error.", ctx.requestId);
    }
  }

  log({
    id: ctx.requestId,
    route: ctx.routeName,
    method: request.method,
    status: response.status,
    ms: Date.now() - started, // for streams: time to response headers
    ...(note ? { note } : {}),
  });
  return response;
}

export default { fetch: handleRequest };
