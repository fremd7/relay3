# relay2 — Claude Code → TokenRouter gateway

A single-file Vercel Function ([api/gateway.js](api/gateway.js)) that lets Claude Code Desktop keep
speaking its native Anthropic Messages protocol while all inference is served by **TokenRouter**: every
request is relayed to TokenRouter's Anthropic-compatible endpoint with the model hard-coded to
`deepseek/deepseek-v4.1-flash-1017-free`. Nothing is stored, logged or proxied beyond that request.

## How it works

```
Claude Code Desktop
  │  POST https://<your-domain>/api/v1/messages   (Gateway base URL = https://<your-domain>/api)
  │  Authorization: Bearer <TokenRouter key>     (typed as the "Gateway API key")
  │  x-relay-access: <value from api/gateway.js> (custom inference header)
  ▼
api/gateway.js (Vercel Function, Node runtime)
  1. Access gate   — the x-relay-access header must match ACCESS_HEADER_VALUE in api/gateway.js,
                     else 403. Runs before routing, body parsing or any upstream work.
  2. Rewrite       — strips non-Anthropic provider fields, deletes the OpenRouter-only `provider`
                     object, drops metadata.user_id, defaults `thinking` to {"type":"disabled"}
                     when the client sent none, and forces model = FIXED.MODEL.
  3. Relay         — POST https://api.tokenrouter.com/v1/messages with the client's key as Bearer,
                     User-Agent claude-cli/2.1.332 (external, cli) and a guaranteed anthropic-version.
                     Claude Code identity headers (x-claude-code-*) are never forwarded and no session
                     header is invented. Status, headers and body (JSON or SSE) stream through
                     untouched; no buffering, no event parsing.
  4. Local routes  — GET /v1/models and /v1/models/{id} serve a static Anthropic-shaped catalog
                     (Claude Fable 5.2 / Sonnet 5.5 / Opus 5.5) so Claude Code's model picker works;
                     the real model/provider is never named in those responses. POST
                     /v1/messages/count_tokens answers 404 (Claude Code falls back to a character
                     estimate). HEAD /api/hello is a bodyless connection-warming probe.
```

The upstream key is supplied per request by the client (never cached between requests): Claude Code
Desktop sends it as `Authorization: Bearer <key>` (or `x-api-key`), and the gateway forwards it
verbatim as a Bearer token. It is never stored, logged or echoed back.

## TokenRouter specifics

- **Endpoint:** `https://api.tokenrouter.com` + `/v1/messages` (Claude Code appends the path). This is
  TokenRouter's native Anthropic-compatible route, per
  <https://www.tokenrouter.com/docs/claude-code-setup>.
- **Auth:** `Authorization: Bearer <key>` — an API key created in the TokenRouter console.
- **Protocol headers:** the client's `anthropic-version` is forwarded verbatim; when it is missing or
  blank the gateway supplies `2023-06-01`. `anthropic-beta` is forwarded verbatim.
- **Model:** `deepseek/deepseek-v4.1-flash-1017-free` — hard-coded; the only place to change it is
  `FIXED.MODEL` in api/gateway.js. TokenRouter model ids are namespaced (`vendor/model`). The current
  id exists in TokenRouter's public model/pricing catalog as a free (`quota_type` 0) model.
- **Endpoint-type caveat:** TokenRouter's public catalog lists this free DeepSeek model under
  `supported_endpoint_types: ["openai","openai-response"]`; the `anthropic-compatible` tag is used by
  Claude models. This gateway intentionally keeps the Anthropic-native passthrough and has not been
  live-tested against the model (no key in this repository). If `/v1/messages` rejects the fixed model,
  there are two documented fallbacks:
  1. point `FIXED.MODEL` at an `anthropic-compatible` model (for example `anthropic/claude-sonnet-4.6`)
     and redeploy — no other code change is needed;
  2. route through TokenRouter's OpenAI-compatible `/v1/chat/completions` with an Anthropic↔OpenAI
     translation layer (not part of this implementation).
- **No session header:** TokenRouter does not require a per-conversation session id.
- **Reasoning default:** requests without a `thinking` field (Claude Code's background classifier calls)
  get `thinking: {"type":"disabled"}` injected so the upstream does not reason by default. Explicit
  client thinking passes untouched. To stop injecting it, delete `INJECTED_THINKING` and its single
  assignment in `rewriteBody`.
- **Rate limits / allowances:** managed by the TokenRouter account; a rejected key surfaces as a 401,
  quota/rate errors pass through with `retry-after` normalized to integer seconds.

## Configuration (all in api/gateway.js, deliberately no env vars)

| What | Where |
|---|---|
| Access gate name/value | `ACCESS_HEADER_NAME` / `ACCESS_HEADER_VALUE` |
| Upstream origin + path | `FIXED.UPSTREAM_ORIGIN` / `FIXED.UPSTREAM_MESSAGES_PATH` |
| Hard-coded model | `FIXED.MODEL` |
| Pinned User-Agent | `FIXED.USER_AGENT` |
| Default anthropic-version | `DEFAULT_ANTHROPIC_VERSION` |
| Injected thinking default | `INJECTED_THINKING` |
| Body size cap | `MAX_REQUEST_BYTES` env (optional; default 4 MiB, ceiling 20 MiB) |

Keep this repository private: anyone who can read `api/gateway.js` can read the access value.

## Deploy (Vercel)

```powershell
vercel --prod
```

- `vercel.json` rewrites every path to `/api/gateway` and pins `maxDuration: 300`, Fluid compute and
  `supportsCancellation` (client disconnects abort the upstream request). These keys are valid in
  Vercel's `vercel.json` schema; the 300 s ceiling depends on the plan.
- No environment variables are required. Bodies > 4.5 MB additionally need the
  `VERCEL_SUPPORT_LARGE_REQUEST_BODY=1` project setting (see the header comment in api/gateway.js).
- After deploy: set Claude Code Desktop's Gateway base URL to `https://<domain>/api`, the Gateway
  API key to the TokenRouter key, and add the access header under custom inference headers. Verify
  with `/status` in Claude Code.
- Live smoke test (the free model is the one risk the offline suite cannot cover):

```powershell
curl.exe -s -X POST "https://<domain>/api/v1/messages" -H "x-relay-access: <ACCESS_VALUE>" -H "Authorization: Bearer $env:TOKENROUTER_API_KEY" -H "anthropic-version: 2023-06-01" -H "content-type: application/json" -d '{"model":"claude-sonnet-5-5","max_tokens":16,"messages":[{"role":"user","content":"ping"}]}'
```

A JSON body with `id`, `content` and `usage` means the route is accepted. An upstream error body is
passed through unchanged, so a model/endpoint rejection is visible directly.

## Testing

```powershell
npm test
```

Runs the offline suite (Node 24, `node --test`): access gate, key forwarding, routing, header policy,
body rewriting (model/provider/thinking/metadata), streaming relay, non-JSON upstream guard, error
mapping, log hygiene, source hygiene and the deploy layout. No network access needed.

## Known quirks and risks

- The fixed free model is subject to TokenRouter's catalog changes; if it is renamed or retired, only
  `FIXED.MODEL` needs editing.
- A non-JSON/non-SSE upstream body (for example an HTML CDN error page) is replaced with an
  Anthropic-shaped JSON error instead of being relayed to Claude Code.
- `anthropic-beta` is forwarded verbatim; an upstream that rejects a beta value surfaces its 4xx body.
- Background classifier calls are made cheap by the injected `thinking.disabled`; if the fixed model
  rejects that field, use the one-constant removal described above.
