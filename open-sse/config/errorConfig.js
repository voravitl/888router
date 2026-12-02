// OpenAI-compatible error types mapping (client-facing)
export const ERROR_TYPES = {
  400: { type: "invalid_request_error", code: "bad_request" },
  401: { type: "authentication_error", code: "invalid_api_key" },
  402: { type: "billing_error", code: "payment_required" },
  403: { type: "permission_error", code: "insufficient_quota" },
  404: { type: "invalid_request_error", code: "model_not_found" },
  406: { type: "invalid_request_error", code: "model_not_supported" },
  429: { type: "rate_limit_error", code: "rate_limit_exceeded" },
  500: { type: "server_error", code: "internal_server_error" },
  502: { type: "server_error", code: "bad_gateway" },
  503: { type: "server_error", code: "service_unavailable" },
  504: { type: "server_error", code: "gateway_timeout" }
};

// Default error messages per status code (client-facing)
export const DEFAULT_ERROR_MESSAGES = {
  400: "Bad request",
  401: "Invalid API key provided",
  402: "Payment required",
  403: "You exceeded your current quota",
  404: "Model not found",
  406: "Model not supported",
  429: "Rate limit exceeded",
  500: "Internal server error",
  502: "Bad gateway - upstream provider error",
  503: "Service temporarily unavailable",
  504: "Gateway timeout"
};

// Exponential backoff config for rate limits
export const BACKOFF_CONFIG = {
  base: 2000,
  max: 5 * 60 * 1000,
  maxLevel: 15
};

// Default cooldown for transient/unknown errors
export const TRANSIENT_COOLDOWN_MS = 30 * 1000;

// Hard cap for provider-reported rate limit cooldown (e.g. codex resets_at can be 5-6h)
export const MAX_RATE_LIMIT_COOLDOWN_MS = 30 * 60 * 1000;

// Long quarantine windows for account restriction / verification challenges so 888router
// stops hammering flagged OAuth accounts (especially Google Antigravity) every few minutes.
export const ACCOUNT_VALIDATION_PARK_MS = 6 * 60 * 60 * 1000; // 6 hours
export const ANTIGRAVITY_PERMISSION_COOLDOWN_MS = 60 * 60 * 1000; // 1 hour
export const ANTIGRAVITY_429_MIN_COOLDOWN_MS = 60 * 1000; // 1 minute minimum floor on bare 429s

export const ACCOUNT_RESTRICTION_PATTERNS = /validation_required|verify your account|account_disabled|account(?:\s+(?:is|has\s+been))?\s+(?:disabled|suspended)|terms of service/i;

// Cooldown durations (ms)
const COOLDOWN = {
  long: 2 * 60 * 1000,
  short: 5 * 1000,
};

// How long a proxy pool is held OUT of rotation after its host suspended the
// deployment for exceeding a usage quota.
//
// This is deliberately separate from checkFallbackError's cooldownMs. Those are
// two different clocks and conflating them breaks one of the two:
//   - cooldownMs (short, 5s) paces the hop to the NEXT pool inside a single
//     request — combo.js waits it out before falling through (see the transient
//     5xx wait there). Making it long stalls the request.
//   - POOL_SUSPEND_PARK_MS keeps the dead relay from being handed back on
//     LATER requests. A suspended relay stays down until its quota window
//     resets (hours), so parking it for seconds means rotation keeps returning
//     to it indefinitely.
export const POOL_SUSPEND_PARK_MS = 30 * 60 * 1000;

/**
 * Unified error classification rules.
 * Checked top-to-bottom: text rules first (by order), then status rules.
 * Each rule: { text?, status?, cooldownMs?, backoff?, noFallback? }
 *   - text: substring match (case-insensitive) on error message
 *   - status: HTTP status code match
 *   - cooldownMs: fixed cooldown duration
 *   - backoff: true = use exponential backoff (rate limit)
 *   - noFallback: true = error is not account-specific (e.g. a gateway
 *     input-size limit); do not rotate accounts or lock the account —
 *     surface the error to the client instead.
 *   - modelError: true = skip to next combo model (no account rotation).
 *   - permanentModelError: true = subset of modelError that is request-
 *     INDEPENDENT — the model identity itself is dead upstream (not
 *     supported / not found). Safe to park across requests. Request-scoped
 *     modelError (context length, 413, transient overload) must NOT set
 *     this: locking on those bans a healthy model for one bad request.
 *   - parkScope: "pool" | "provider" (default "provider"). "pool" means the
 *     RELAY itself is at fault, so it leaves rotation for every provider.
 *     "provider" means this provider's quota/credentials through that relay
 *     are at fault — the relay is healthy for its siblings, so only
 *     (pool, provider) may be parked. One relay serves every noAuth provider;
 *     before the split, opencode's 429 took the relay away from mimo-free and
 *     mimo-free's 402 took it away from opencode (both observed live
 *     2026-10-25). checkFallbackError returns it as `parkScope`.
 */
export const ERROR_RULES = [
  // --- Text-based rules (checked first, order = priority) ---

  // Model-level errors: model doesn't exist or isn't supported upstream.
  // Retrying with another account of the same provider is pointless (same
  // model = same error). Account-level: shouldFallback=false (skip accounts).
  // Combo-level: modelError=true → skip to next model immediately.
  { text: "not supported",    modelError: true, permanentModelError: true },
  { text: "model not found",  modelError: true, permanentModelError: true },
  { text: "model_not_found",  modelError: true, permanentModelError: true },
  { text: "unknown model",    modelError: true, permanentModelError: true },
  { text: "does not exist",   modelError: true, permanentModelError: true },
  { text: "invalid model",    modelError: true, permanentModelError: true },
  { text: "not available in", modelError: true, permanentModelError: true },
  { text: "endpoint is unavailable", modelError: true, permanentModelError: true },
  { text: "model is unavailable", modelError: true, permanentModelError: true },
  // A retired model id upstream (opencode.ai answers 410 with
  // {"type":"error","error":{"type":"ModelDeprecated","message":"Model X has
  // been deprecated."}}). The model identity is dead; the transport is not.
  //
  // This rule is load-bearing beyond the single model: the opencode relay is
  // SHARED by every `oc/*` model, so when a 410 fell through to the default
  // transient rule (shouldFallback=true, 30s) markAccountUnavailable PARKED
  // the shared pool — and every sibling model (beam-free, glm-5.3-flash-free,
  // longcat, minimax) then failed with the same 410 body, naming a model the
  // caller never asked for. One dead id took down the whole provider.
  //
  // The status rule below covers the same ground when the body does not carry
  // the text (a bare 410, or a body that names the deprecation differently).
  { text: "has been deprecated", modelError: true, permanentModelError: true },
  { text: "modeldeprecated",     modelError: true, permanentModelError: true },
  // The model does not speak the requested protocol/endpoint (opencode.ai
  // answers 400 {"type":"ModelDeprecated"…} / ModelProtocolUnsupported for
  // ids like jev-1.13-free and big-pickle on /chat/completions).
  //
  // Same blast radius as the 410 above: the opencode relay is shared by every
  // `oc/*` model, so classifying this 400 as a transient failure parked the
  // relay and every sibling model then answered 400 with a body about a
  // protocol the caller never requested (observed live 2026-10-21 13:56).
  //
  // Matched on TEXT, never on the bare 400 status: a 400 is the most generic
  // failure there is (bad request, malformed tool-call JSON, an unsupported
  // request shape), and only the model-identity phrasing is safe to park on.
  { text: "modelprotocolunsupported", modelError: true, permanentModelError: true },
  { text: "does not support this protocol", modelError: true, permanentModelError: true },
  { text: "isn't included in", modelError: true, permanentModelError: true },
  { text: "is not included in", modelError: true, permanentModelError: true },
  // Model-level transient overload (e.g. Kiro 500 "reason": "MODEL_TEMPORARILY_UNAVAILABLE").
  // Retrying with another account of the same provider is pointless — the model
  // is overloaded for everyone. Model-level: combo skips to next model, and a
  // single-model request surfaces the error (after the executor's single in-place
  // 500 retry, see DEFAULT_RETRY_CONFIG.500). Matched on the lowercased error
  // text, so use the underscore spelling of Kiro's exact reason.
  { text: "model_temporarily_unavailable", modelError: true },
  { text: "\"type\":\"modelerror\"", modelError: true },
  { text: "promotion has ended", modelError: true },

  { text: "no credentials",           cooldownMs: COOLDOWN.long },
  { text: "request not allowed",      cooldownMs: COOLDOWN.short },
  { text: "improperly formed request", cooldownMs: COOLDOWN.long },
  // Input/output capacity belongs to the selected model, not account health.
  // Do not rotate/park accounts; let the combo try another provider unchanged.
  { text: "content_length_exceeds_threshold", modelError: true },
  { text: "context_length_exceeded", modelError: true },
  { text: "maximum context length", modelError: true },
  { text: "exceed context limit", modelError: true },
  { text: "exceeds the context", modelError: true },
  { text: "exceeds the model context", modelError: true },
  { text: "exceed the model context", modelError: true },
  { text: "[400003]", modelError: true },
  { text: "prompt is too long", modelError: true },
  { text: "input is too long", modelError: true },
  { text: "output_limit_exceeded", modelError: true },
  { text: "cannot preserve full request context", modelError: true },
  { text: "unsupported request:", modelError: true },
  // OpenCode / gateway upstream request-validation rejection (e.g.
  // `Upstream request failed: [invalid_request_error] Invalid request` or
  // `Upstream request failed: [invalid_value] Invalid value for 'tools': maximum number of items is 128.`
  // on an oversized or malformed payload). This is request-scoped: locking
  // `modelLock_*` for 30s on a single 400 request rejection takes a healthy
  // OpenCode Go account/model offline for concurrent normal-sized requests.
  { text: "[invalid_request_error]", modelError: true },
  { text: "[invalid_value]", modelError: true },
  { text: "maximum number of items is", modelError: true },
  // OpenCode Free Tier rate limit — backoff: true makes it escalate like a
  // regular 429 (2s→4s→8s…). But opencode free returns 429 *aggressively*
  // and ALL proxy pools and accounts share the same upstream quota, so
  // rotation never helps — every opencode request hits the same wall. Give
  // it a fixed cooldown so the pool is parked long enough that combo moves
  // on to other providers instead of burning all retries on opencode.
  // MUST stay ABOVE "rate limit" below — the error text "FreeUsageLimitError:
  // Rate limit exceeded" also matches the generic rule.
  // Keep cooldownMs short for intra-request hops while setting parkMs = 60s
  // so missing-Retry-After 429s do not advertise a 5s/0s retry storm window.
  { text: "freeusagelimiterror",         cooldownMs: COOLDOWN.short, parkMs: 60 * 1000 },
  { text: "validation_required",         cooldownMs: COOLDOWN.short, parkMs: ACCOUNT_VALIDATION_PARK_MS, parkScope: "provider" },
  { text: "verify your account",         cooldownMs: COOLDOWN.short, parkMs: ACCOUNT_VALIDATION_PARK_MS, parkScope: "provider" },
  { text: "account has been disabled",   cooldownMs: COOLDOWN.short, parkMs: ACCOUNT_VALIDATION_PARK_MS, parkScope: "provider" },
  { text: "account is disabled",         cooldownMs: COOLDOWN.short, parkMs: ACCOUNT_VALIDATION_PARK_MS, parkScope: "provider" },
  { text: "account disabled",            cooldownMs: COOLDOWN.short, parkMs: ACCOUNT_VALIDATION_PARK_MS, parkScope: "provider" },
  { text: "account_disabled",            cooldownMs: COOLDOWN.short, parkMs: ACCOUNT_VALIDATION_PARK_MS, parkScope: "provider" },
  { text: "account has been suspended",  cooldownMs: COOLDOWN.short, parkMs: ACCOUNT_VALIDATION_PARK_MS, parkScope: "provider" },
  { text: "account is suspended",        cooldownMs: COOLDOWN.short, parkMs: ACCOUNT_VALIDATION_PARK_MS, parkScope: "provider" },
  { text: "account suspended",           cooldownMs: COOLDOWN.short, parkMs: ACCOUNT_VALIDATION_PARK_MS, parkScope: "provider" },
  { text: "terms of service",            cooldownMs: COOLDOWN.short, parkMs: ACCOUNT_VALIDATION_PARK_MS, parkScope: "provider" },
  { text: "rate limit",               backoff: true },
  // Relay host suspended the deployment for exceeding its usage quota (Deno
  // Deploy / Vercel: 503 "(USAGE_EXCEEDED) This application is suspended due to
  // usage limits being exceeded"). Kept ABOVE the "usage limit" rule below:
  // that rule's substring also matches this message ("usage limits") and rules
  // are first-match-wins, so a suspended relay was being classified as an
  // escalating rate limit instead. cooldownMs stays SHORT on purpose — it only
  // paces the hop to the next pool within one request; the long quarantine that
  // keeps a dead relay out of later rotations is POOL_SUSPEND_PARK_MS.
  { text: "usage_exceeded",           cooldownMs: COOLDOWN.short, parkMs: POOL_SUSPEND_PARK_MS, parkScope: "pool" },
  { text: "is suspended",             cooldownMs: COOLDOWN.short, parkMs: POOL_SUSPEND_PARK_MS, parkScope: "pool" },
  // Vercel answers 402 "Payment required / DEPLOYMENT_DISABLED" for a relay
  // whose deployment was disabled. Observed live every 2 minutes on
  // vercel-relay2: with only the status-402 rule (COOLDOWN.long) it re-entered
  // rotation on a 120s clock forever, burning a request and returning a bogus
  // 402 to whichever provider was unlucky. A disabled deployment does not come
  // back in two minutes — same class as a suspended relay.
  { text: "deployment_disabled",      cooldownMs: COOLDOWN.short, parkMs: POOL_SUSPEND_PARK_MS, parkScope: "pool" },
  { text: "deployment disabled",      cooldownMs: COOLDOWN.short, parkMs: POOL_SUSPEND_PARK_MS, parkScope: "pool" },
  { text: "usage limit",              backoff: true },
  { text: "too many requests",        backoff: true },
  { text: "quota exceeded",           backoff: true },
  { text: "user quota exhausted",     backoff: true },
  { text: "insufficient_quota",       backoff: true },
  { text: "insufficient quota",       backoff: true },
  { text: "额度不足",                 backoff: true },
  { text: "capacity",                 backoff: true },
  { text: "overloaded",               backoff: true },

  // --- Status-based rules (fallback when text doesn't match) ---
  { status: 401, cooldownMs: COOLDOWN.long },
  { status: 402, cooldownMs: COOLDOWN.long },
  { status: 403, cooldownMs: COOLDOWN.long },
  // 404 = model not found → don't cycle accounts, let combo skip to next model
  { status: 404, modelError: true, permanentModelError: true },
  // 410 = Gone → the model identity is retired upstream (opencode.ai's
  // ModelDeprecated). Same class as 404: the model is gone, the transport is
  // healthy. This MUST NOT rotate accounts and MUST NOT park a proxy pool —
  // the opencode relay is shared by every `oc/*` model, so parking it on one
  // dead id killed every sibling model too (2026-10-21 incident: beam-free,
  // glm-5.3-flash-free, longcat and minimax all failed with the same 410
  // body naming a model the caller never requested).
  { status: 410, modelError: true, permanentModelError: true },
  // 413 = payload too large: request-scoped, NOT permanent — never park.
  { status: 413, modelError: true },
  { status: 429, backoff: true },
  // 503/502/504 transient — shouldFallback so account layer rotates pools,
  // but short cooldown so combo doesn't stall on one exhausted proxy relay.
  // parkMs = TRANSIENT_COOLDOWN_MS (30s): a transient relay usually recovers in
  // ~10-30s. Without a parkMs here, the fallback in markAccountUnavailable used
  // cooldownMs (5s), so a Vercel relay that needed ~20s to recover was handed
  // straight back within seconds — combo burned the wait then fell through to
  // the next provider while the relay was still down.
  { status: 503, cooldownMs: COOLDOWN.short, parkMs: TRANSIENT_COOLDOWN_MS, parkScope: "pool" },
  { status: 502, cooldownMs: COOLDOWN.short, parkMs: TRANSIENT_COOLDOWN_MS, parkScope: "pool" },
  { status: 504, cooldownMs: COOLDOWN.short, parkMs: TRANSIENT_COOLDOWN_MS, parkScope: "pool" },
];

// Invariant: a park window must always EXCEED the hop cooldown of the same
// rule. cooldownMs paces the hop to the next pool within one request; parkMs
// keeps the pool out of LATER rotations. If park <= cooldown, the pool is
// handed straight back the moment the hop wait ends — the exact loop this
// mechanism exists to stop. Enforced at load so a future edit cannot invert
// them silently.
for (const rule of ERROR_RULES) {
  if (rule.parkMs && rule.cooldownMs && rule.parkMs <= rule.cooldownMs) {
    throw new Error(
      `errorConfig: rule ${rule.text ? `text:"${rule.text}"` : `status:${rule.status}`} has parkMs (${rule.parkMs}) <= cooldownMs (${rule.cooldownMs}) — park must exceed cooldown`,
    );
  }
}

/**
 * Who owns the fault behind a fallback: the relay ("pool") or the provider
 * behind it ("provider")? Returned by checkFallbackError, resolved from the
 * same `parkScope` field on the matched rule so the two classifications cannot
 * drift.
 *
 * A virtual pool connection is a bare relay hop: it holds no credentials of
 * its own. That makes the distinction load-bearing — a relay parked for a
 * provider-scoped verdict is a relay taken away from every other provider
 * sharing it (see the `parkScope` note in the rules above).
 */

// Backward compat: COOLDOWN_MS object (used by index.js re-export)
export const COOLDOWN_MS = {
  unauthorized: COOLDOWN.long,
  paymentRequired: COOLDOWN.long,
  notFound: COOLDOWN.long,
  transient: TRANSIENT_COOLDOWN_MS,
  requestNotAllowed: COOLDOWN.short,
};
