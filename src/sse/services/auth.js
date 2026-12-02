import { getProviderConnections, validateApiKey, updateProviderConnection, getSettings } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { getProxyPools, updateProxyPool, getProxyPoolById } from "@/lib/db/repos/proxyPoolsRepo";
import { formatRetryAfter, checkFallbackError, isModelLockActive, buildModelLockUpdate, getEarliestModelLockUntil } from "open-sse/services/accountFallback.js";
import { isPairBlocked, isQuotaTrackedProvider } from "./providerQuota.js";
import {
  MAX_RATE_LIMIT_COOLDOWN_MS,
  TRANSIENT_COOLDOWN_MS,
  ACCOUNT_VALIDATION_PARK_MS,
  ANTIGRAVITY_PERMISSION_COOLDOWN_MS,
  ANTIGRAVITY_429_MIN_COOLDOWN_MS,
  ACCOUNT_RESTRICTION_PATTERNS,
} from "open-sse/config/errorConfig.js";
import { isLocalProviderError } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { resolveProviderId, FREE_PROVIDERS, AI_PROVIDERS } from "@/shared/constants/providers.js";
import { isRetiredProvider } from "open-sse/config/retiredProviders.js";
import { partitionByQuotaHealth, QUOTA_AVOID_THRESHOLD_PCT, QUOTA_SNAPSHOT_MAX_AGE_MS } from "open-sse/services/quotaSnapshot.js";
import { pickByScore } from "open-sse/services/accountScoring.js";
import * as log from "../utils/logger.js";

// Mutex to prevent race conditions during account selection
let selectionMutex = Promise.resolve();

// Providers whose noAuth lane must NEVER ride a vercel/cloudflare/deno RELAY
// pool. A relay is an HTTP forwarder that originates its OWN TLS session, so a
// TLS-fingerprint gate upstream sees the relay's ClientHello, not ours.
// Evidence (probe 2026-10-29, opencode.ai/zen/v1 free tier): native Node TLS →
// 429 FreeUsageLimitError; wreq-js cipher-list ClientHello → 200; the live
// gateway's `conn=Public:cloudflare-relay` hops all answered 429 and parked the
// relay for opencode. HTTP proxy pools (CONNECT tunnel, our TLS end-to-end)
// and Direct stay eligible. Every other provider keeps using relays.
const RELAY_INELIGIBLE_NOAUTH_PROVIDERS = new Set(["opencode"]);
// Pool types resolved as relays (vercelRelayUrl, source = type) — mirrors
// src/lib/network/connectionProxy.js. Read off the pool row so auto-rotate
// needs no extra resolve per pool.
const RELAY_POOL_TYPES = new Set(["vercel", "cloudflare", "deno"]);

/**
 * A proxy pool carries two kinds of park, and they are not interchangeable:
 *
 *   transport  (pool row `unavailableUntil`)     — the relay itself is down
 *                                                  (dead deployment, suspended
 *                                                  host, 5xx). Out for everyone.
 *   provider   (`data.providerParks[providerId]`) — this provider's quota or
 *                                                  credentials through that
 *                                                  relay are exhausted. The
 *                                                  relay is healthy for its
 *                                                  siblings, so only this
 *                                                  provider skips it.
 *
 * One relay hop serves every noAuth provider. Before the split a provider's
 * 429 parked the row, which removed the relay from every other provider's
 * rotation and then reported SOMEONE ELSE's error as that provider's cause
 * (observed live 2026-10-25: `mimo-free | all proxy pools parked [400]` after
 * opencode's 429s, and vice versa).
 *
 * Inside a provider's park the models are tracked separately: the evidence
 * says the quota wall is per MODEL (on one opencode account
 * `muse-spark-1.3-contributor-free` answered FreeUsageLimitError on every
 * request while `space-bunny-free` served normally — see the note in
 * providerQuota.js). A model-less entry means "every model of this provider
 * is parked here" — that is what a credential-level failure is.
 *
 * Returns the entry when the provider is still parked on this pool, else null.
 */
function providerParkOf(pool, providerId, model = null) {
  if (!providerId) return null;
  const entry = pool?.providerParks?.[providerId];
  if (!entry) return null;
  const now = Date.now();
  const alive = (e) => e?.until && new Date(e.until).getTime() > now;
  // Most specific first: the model this request wants.
  const modelEntry = model ? entry.models?.[model] : null;
  if (alive(modelEntry)) return { ...modelEntry, until: new Date(modelEntry.until).getTime() };
  // Then the account-wide park (a credential-level failure blocks every model).
  if (alive(entry)) return { ...entry, until: new Date(entry.until).getTime() };
  return null;
}

/**
 * Get provider credentials from localDb
 * Filters out unavailable accounts and returns the selected account based on strategy
 * @param {string} provider - Provider name
 * @param {Set<string>|string|null} excludeConnectionIds - Connection ID(s) to exclude (for retry with next account)
 * @param {string|null} model - Model name for per-model rate limit filtering
 */
export async function getProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  // Normalize to Set for consistent handling
  const excludeSet = excludeConnectionIds instanceof Set
    ? excludeConnectionIds
    : (excludeConnectionIds ? new Set([excludeConnectionIds]) : new Set());
  const preferredConnectionId = options?.preferredConnectionId || null;
  // Acquire mutex to prevent race conditions
  const currentMutex = selectionMutex;
  let resolveMutex;
  selectionMutex = new Promise(resolve => { resolveMutex = resolve; });

  try {
    await currentMutex;

    // Resolve alias to provider ID (e.g., "kc" -> "kilocode")
    const providerId = resolveProviderId(provider);

    if (isRetiredProvider(provider) || isRetiredProvider(providerId)) {
      log.warn("AUTH", `Retired provider refused: ${providerId || provider}`);
      return null;
    }

    function buildStrikeBlockedResult(strikeBlock, lastError = null) {
      const retryAfter = new Date(strikeBlock).toISOString();
      return {
        allRateLimited: true,
        retryAfter,
        retryAfterHuman: formatRetryAfter(retryAfter),
        lastError,
        lastErrorCode: 429,
      };
    }

    // Resolve the NEXT eligible virtual noAuth connection (single pool resolve).
    // Auto-rotate: no specific proxyPoolId → pick the first active pool not yet
    // excluded, resolve only that one (avoids N+1 sequential resolves).
    // Specific pool → legacy "noauth" id. Returns null when none eligible.
    async function pickVirtualNoAuthConnection(providerId, excludeSet) {
      if (providerId === "ollama-local") {
        return {
          id: "noauth",
          connectionId: "noauth",
          provider: providerId,
          connectionName: "Local Bridge",
          isActive: true,
          accessToken: "public",
          providerSpecificData: {
            connectionProxyEnabled: false,
            connectionProxyUrl: "",
            connectionNoProxy: "",
            connectionProxyPoolId: null,
            vercelRelayUrl: "",
          },
        };
      }
      const settings = await getSettings();
      const override = (settings.providerStrategies || {})[providerId] || {};
      const specificPoolId = override.proxyPoolId || "";

      if (specificPoolId === "__direct__") {
        const strikeBlock = isQuotaTrackedProvider(providerId) && model
          ? isPairBlocked(providerId, "noauth", model)
          : null;
        if (strikeBlock && strikeBlock > Date.now()) {
          log.warn("AUTH", `${providerId} | direct noauth strike-blocked until ${new Date(strikeBlock).toISOString()}`);
          return buildStrikeBlockedResult(strikeBlock);
        }
        return {
          id: "noauth",
          connectionId: "noauth",
          provider: providerId,
          connectionName: "Direct Connection",
          isActive: true,
          accessToken: "public",
          providerSpecificData: {
            connectionProxyEnabled: false,
            connectionProxyUrl: "",
            connectionNoProxy: "",
            connectionProxyPoolId: null,
            vercelRelayUrl: "",
          },
        };
      }

      if (specificPoolId) {
        const resolvedProxy = await resolveConnectionProxyConfig({ proxyPoolId: specificPoolId });
        if (!resolvedProxy.connectionProxyUrl && !resolvedProxy.vercelRelayUrl) {
          log.warn("AUTH", `Provider ${providerId} specific proxy pool ${specificPoolId} has no proxy/relay URL`);
          return null;
        }
        // This branch mints bare `noauth` on EVERY call without rotation, so a
        // pool whose quota breaker has tripped must not be handed back — the
        // strike was recorded under the connectionId chat actually used (see
        // the picker loop below for the key-shape explanation), and skipping
        // the read here meant the 429-storm path stayed unguarded (PR #492
        // review F1, HIGH). Same downstream shape as the all-parked case:
        // chat.js turns allRateLimited into 429 + Retry-After.
        const strikeBlock = isQuotaTrackedProvider(providerId) && model
          ? (isPairBlocked(providerId, `noauth:${specificPoolId}`, model)
            ?? isPairBlocked(providerId, "noauth", model))
          : null;
        if (strikeBlock && strikeBlock > Date.now()) {
          log.warn("AUTH", `${providerId} | pinned pool ${specificPoolId} strike-blocked until ${new Date(strikeBlock).toISOString()}`);
          return buildStrikeBlockedResult(strikeBlock);
        }
        // A pinned RELAY cannot carry a TLS-gated lane (see
        // RELAY_INELIGIBLE_NOAUTH_PROVIDERS): go Direct, loudly, instead of
        // sending every request through a transport the upstream refuses.
        // Placed after the strike check so the breaker still guards the bare
        // `noauth` id that Direct also uses.
        // resolveConnectionProxyConfig reports a relay as source = pool.type
        // (the same field the auto-rotate filter below reads off the row).
        if (RELAY_INELIGIBLE_NOAUTH_PROVIDERS.has(providerId) && RELAY_POOL_TYPES.has(resolvedProxy.source)) {
          log.warn("AUTH", `${providerId} | pinned pool ${specificPoolId} is a ${resolvedProxy.source} relay; relays cannot carry this lane — using Direct`);
          return {
            id: "noauth",
            connectionId: "noauth",
            provider: providerId,
            connectionName: "Direct Connection",
            isActive: true,
            accessToken: "public",
            providerSpecificData: {
              connectionProxyEnabled: false,
              connectionProxyUrl: "",
              connectionNoProxy: "",
              connectionProxyPoolId: null,
              vercelRelayUrl: "",
            },
          };
        }
        return {
          id: "noauth",
          connectionId: "noauth",
          provider: providerId,
          connectionName: "Public",
          isActive: true,
          accessToken: "public",
          providerSpecificData: {
            connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
            connectionProxyUrl: resolvedProxy.connectionProxyUrl,
            connectionNoProxy: resolvedProxy.connectionNoProxy,
            connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
            vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
          },
        };
      }

      // Auto-rotate: first active pool not yet excluded. A pool marked
      // unavailable by markAccountUnavailable (unavailableUntil in the future)
      // is skipped for the rest of its cooldown window — otherwise the pool
      // that just 503'd is picked again immediately on the next request
      // (relay-suspend rotation bug).
      const allPools = await getProxyPools({ isActive: true });
      // Relay pools are not candidates at all for a relay-ineligible provider:
      // dropped HERE (cheaply, on pool.type — no resolve per pool) so they
      // count neither as healthy/stale nor in the all-parked verdict below. A
      // relay-only setup therefore routes Direct instead of reporting "all
      // proxy pools parked" off a relay this lane must not use anyway.
      const pools = RELAY_INELIGIBLE_NOAUTH_PROVIDERS.has(providerId)
        ? allPools.filter((pool) => !RELAY_POOL_TYPES.has(pool?.type))
        : allPools;
      const exclude = excludeSet instanceof Set ? excludeSet : new Set();
      // Healthy candidates first; stale-unavailable pools (window lapsed, not
      // yet seen working again) are re-admitted ONLY when no healthy pool
      // remains. Without this fallback a stale pool could never be selected
      // again — clearAccountError fires on a successful request through it,
      // but it is never selected — so every relay ends up quarantined forever
      // → hard outage.
      const now = Date.now();
      const healthy = [];
      const stale = [];
      for (const pool of pools) {
        const pid = pool?.id;
        if (!pid || exclude.has(`noauth:${pid}`)) continue;
        // A provider-scoped park skips this pool for THIS provider only; the
        // transport park (unavailableUntil) skips it for everyone.
        const provPark = providerParkOf(pool, providerId, model);
        const transportUntil = pool.unavailableUntil ? new Date(pool.unavailableUntil).getTime() : 0;
        const parkedUntil = Math.max(provPark?.until || 0, transportUntil);
        // Strike breaker (providerQuota): a pool that tripped the quota
        // breaker is cache-blocked for the requested MODEL for its window
        // even when its DB park has lapsed — without this the pool is
        // re-selected immediately and the breaker never engages (review F1,
        // probe-proven).
        // The chat handler reports strikes with whatever connectionId it was
        // given. Auto-rotate pools mint `noauth:<poolId>` connection ids, but
        // the legacy specific-pool strategy returns bare `noauth` — so BOTH
        // keys must be consulted or the block is written under one key and
        // read under another (seen live: 7 429s on the same pool inside 13s,
        // every 3rd one recording but never blocking).
        const strikeBlock = isQuotaTrackedProvider(providerId) && model
          ? (isPairBlocked(providerId, `noauth:${pid}`, model)
            ?? isPairBlocked(providerId, "noauth", model))
          : null;
        if (strikeBlock && strikeBlock > now) {
          log.debug("AUTH", `Skipping pool ${pid}: strike-blocked until ${new Date(strikeBlock).toISOString()}`);
          continue;
        }
        if (parkedUntil > now) {
          const who = provPark && provPark.until >= transportUntil ? ` for ${providerId}` : "";
          log.debug("AUTH", `Skipping pool ${pid}${who}: parked until ${new Date(parkedUntil).toISOString()}`);
          continue;
        }
        if (pool.testStatus === "unavailable") {
          stale.push(pool); // transport window lapsed, not yet seen working again
          continue;
        }
        healthy.push(pool);
      }
      for (const pool of [...healthy, ...stale]) {
        const pid = pool?.id;
        if (!pid) continue;
        if (pool.testStatus === "unavailable") {
          log.debug("AUTH", `Re-admitting stale-unavailable pool ${pid}: no healthy pool left`);
        }
        const resolvedProxy = await resolveConnectionProxyConfig({ proxyPoolId: pid });
        if (!resolvedProxy.connectionProxyUrl && !resolvedProxy.vercelRelayUrl) {
          log.warn("AUTH", `Skipping pool ${pid}: no proxy/relay URL`);
          continue;
        }
        return {
          id: `noauth:${pid}`,
          connectionId: `noauth:${pid}`,
          provider: providerId,
          model: model || null,
          connectionName: `Public:${pool.name || pid.slice(0, 8)}`,
          isActive: true,
          accessToken: "public",
          providerSpecificData: {
            connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
            connectionProxyUrl: resolvedProxy.connectionProxyUrl,
            connectionNoProxy: resolvedProxy.connectionNoProxy,
            connectionProxyPoolId: pid,
            vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
          },
        };
      }

      // No eligible pool used on a first call (no excludes). Three cases:
      //   - zero pools configured → fall back to direct (legacy "always can
      //     use Public direct").
      //   - pools exist, none unavailable, but all lack a usable URL → fall
      //     back to direct (config problem, not a pool failure — the tests
      //     pin this: "active pools but all lack relay URL").
      //   - pools exist and healthy/stale candidates all lacked URLs →
      //     exhausted, NOT direct. Bypassing to a raw noauth connection is
      //     exactly how a failing relay gets hammered without rotation.
      // When mid-rotation (excludes present), treat as exhausted → null,
      // UNLESS every pool is parked by a rate limit — then return
      // allRateLimited so chat.js sends 429 + Retry-After (not 404 "No active
      // credentials"), which makes Claude Code retry after the reset window
      // instead of showing "model may not exist".
      if (exclude.size === 0 && (pools.length === 0 || healthy.length > 0)) {
        const strikeBlock = isQuotaTrackedProvider(providerId) && model
          ? isPairBlocked(providerId, "noauth", model)
          : null;
        if (strikeBlock && strikeBlock > now) {
          log.warn("AUTH", `${providerId} | direct noauth strike-blocked until ${new Date(strikeBlock).toISOString()}`);
          return buildStrikeBlockedResult(strikeBlock);
        }
        return {
          id: "noauth",
          connectionId: "noauth",
          provider: providerId,
          connectionName: "Public",
          isActive: true,
          accessToken: "public",
          providerSpecificData: {
            connectionProxyEnabled: false,
            connectionProxyUrl: "",
            connectionNoProxy: "",
            connectionProxyPoolId: null,
            vercelRelayUrl: "",
          },
        };
      }
      // All pools parked (rate-limited) or excluded — check if any are still
      // in a cooldown window. If so, return allRateLimited with the earliest
      // reset time so the client gets 429 + Retry-After instead of 404.
      // Parse the actual upstream status from the pool's lastError (format
      // "[NNN]: ...") rather than assuming 429 — pools can be parked by 503
      // (usage_exceeded / suspended relay) too, and the client should see the
      // real status, not a misleading 429.
      let earliestReset = null;
      let earliestPoolError = null;
      let earliestStatus = null;
      if (pools.length === 0 && isQuotaTrackedProvider(providerId) && model) {
        const strikeBlock = isPairBlocked(providerId, "noauth", model);
        if (strikeBlock && strikeBlock > now) {
          earliestReset = strikeBlock;
          earliestPoolError = null;
          earliestStatus = 429;
        }
      }
      for (const pool of pools) {
        // A strike-blocked pool carries a real window even with no DB park.
        // Both key shapes — see the skip branch above for why.
        if (isQuotaTrackedProvider(providerId) && model) {
          const strikeBlock = isPairBlocked(providerId, `noauth:${pool?.id}`, model)
            ?? isPairBlocked(providerId, "noauth", model);
          if (strikeBlock && strikeBlock > now && (!earliestReset || strikeBlock < earliestReset)) {
            earliestReset = strikeBlock;
            earliestPoolError = pool.lastError || null;
            earliestStatus = null;
          }
        }
        // This provider's own park on this pool, carrying ITS status/error —
        // the previous code fell through to the transport fields and reported
        // whichever OTHER provider's failure last touched the row (live:
        // `mimo-free | all proxy pools parked [400]`).
        const provPark = providerParkOf(pool, providerId, model);
        if (provPark && (!earliestReset || provPark.until < earliestReset)) {
          earliestReset = provPark.until;
          earliestPoolError = provPark.lastError || null;
          earliestStatus = provPark.status || null;
        }
        if (!pool.unavailableUntil) continue;
        const until = new Date(pool.unavailableUntil).getTime();
        if (until > now) {
          if (!earliestReset || until < earliestReset) {
            earliestReset = until;
            earliestPoolError = pool.lastError || null;
            earliestStatus = null;
          }
        }
      }
      if (earliestReset) {
        const retryAfter = new Date(earliestReset).toISOString();
        // The status comes from the park itself when it carries one (a
        // provider-scoped park stores the status it was written with); the
        // transport park only has the "[NNN]: ..." text to parse.
        const statusMatch = earliestPoolError && earliestPoolError.match(/\[(\d{3})\]/);
        const errorCode = earliestStatus || (statusMatch ? Number(statusMatch[1]) : 429);
        log.warn("AUTH", `${providerId} | all proxy pools parked [${errorCode}], retry after ${formatRetryAfter(retryAfter)}`);
        return {
          allRateLimited: true,
          retryAfter,
          retryAfterHuman: formatRetryAfter(retryAfter),
          lastError: earliestPoolError || "All proxy pools unavailable",
          lastErrorCode: errorCode,
        };
      }
      return null; // all pools excluded / no eligible pools remain, none parked
    }

    // Inject virtual connection(s) for no-auth free providers.
    // Picks the NEXT eligible pool (first not excluded) so chat.js's fallback
    // loop rotates across pools on failure. Returns null when every pool has
    // been tried (exhausted).
    // `keyed` is reused as `connections` below to avoid querying twice.
    let keyed = null;
    if (FREE_PROVIDERS[providerId]?.noAuth || AI_PROVIDERS[providerId]?.noAuth) {
      // Prefer user-supplied keyed connections (BYOK) over anonymous pools:
      // upstream blocks anonymous third-party free-tier calls (403
      // FreeTierError), so a saved key must win whenever one is usable.
      keyed = await getProviderConnections({ provider: providerId, isActive: true });
      const excluded = excludeSet instanceof Set ? excludeSet : new Set();
      const hasUsableKey = keyed.some((c) => {
        if (excluded.has(c.id)) return false;
        if (isModelLockActive(c, model)) return false;
        return !!(
          (typeof c.apiKey === "string" && c.apiKey.trim()) ||
          (typeof c.accessToken === "string" && c.accessToken.trim())
        );
      });
      if (!hasUsableKey) {
        const chosen = await pickVirtualNoAuthConnection(providerId, excludeSet);
        if (!chosen) {
          log.warn("AUTH", `${provider} | all proxy pools exhausted (or none eligible)`);
          return null;
        }
        // pickVirtualNoAuthConnection returns two shapes: a virtual connection,
        // or the all-parked VERDICT ({allRateLimited:true}). Logging the verdict
        // as a pool printed "Using opencode proxy pool: undefined" — a lie that
        // hid the real cause (2026-10-25). Hand it up untouched; chat.js turns
        // it into 429 + Retry-After.
        if (chosen.allRateLimited) return chosen;
        log.info("AUTH", `Using ${provider} proxy pool: ${chosen.connectionName}`);
        return chosen;
      }
      log.info("AUTH", `${provider} | keyed connection available, skipping anonymous pool (BYOK)`);
    }

    const connections = keyed ?? await getProviderConnections({ provider: providerId, isActive: true });
    log.debug("AUTH", `${provider} | total connections: ${connections.length}, excludeIds: ${excludeSet.size > 0 ? [...excludeSet].join(",") : "none"}, model: ${model || "any"}`);

    if (connections.length === 0) {
      if (AI_PROVIDERS[providerId]?.hasFree || AI_PROVIDERS[providerId]?.noAuth) {
        log.info("AUTH", `No saved credentials for ${provider}, using virtual free mode with proxy pool`);
        const chosen = await pickVirtualNoAuthConnection(providerId, excludeSet);
        if (!chosen) {
          log.warn("AUTH", `${provider} | all proxy pools exhausted (or none eligible)`);
          return null;
        }
        return chosen;
      }
      log.warn("AUTH", `No credentials for ${provider}`);
      return null;
    }

    // Filter out model-locked and excluded connections
    // Quota tracking is lazy: only populated after that account returned 409/429.
    const quotaTracked = isQuotaTrackedProvider(providerId) && model;

    // Filter out model-locked, excluded, and quota-exhausted connections.
    const availableConnections = connections.filter(c => {
      if (excludeSet.has(c.id)) return false;
      if (isModelLockActive(c, model)) return false;
      // Quota-tracked: skip if the cache/breaker has this pair blocked. The
      // entry carries the TRUE resetAt (an 80h antigravity account window, or
      // a strike-block deadline), which the persisted modelLock_* cannot hold
      // — MAX_RATE_LIMIT_COOLDOWN_MS caps it at 30m. Both the strike breaker
      // and the quota cache key on connection+MODEL, so only this pair skips
      // and sibling models on the same account keep serving.
      if (quotaTracked) {
        const blockedUntil = isPairBlocked(providerId, c.id, model);
        if (blockedUntil) {
          const account = c.id?.slice(0, 8) || "unknown";
          log.info("AUTH", `${account} | CACHE_BLOCK ${model} — skip upstream until ${new Date(blockedUntil).toISOString()}`);
          return false;
        }
      }
      return true;
    });

    log.debug("AUTH", `${provider} | available: ${availableConnections.length}/${connections.length}`);
    connections.forEach(c => {
      const excluded = excludeSet.has(c.id);
      const locked = isModelLockActive(c, model);
      if (excluded || locked) {
        const lockUntil = getEarliestModelLockUntil(c);
        log.debug("AUTH", `  → ${c.id?.slice(0, 8)} | ${excluded ? "excluded" : ""} ${locked ? `modelLocked(${model}) until ${lockUntil}` : ""}`);
      }
    });

    if (availableConnections.length === 0) {
      // Find earliest lock expiry across all connections for retry timing.
      // Include the quota cache's own resetAt so an all-exhausted provider
      // reports its REAL window, not the 30-minute capped modelLock.
      const lockedConns = connections.filter(c => isModelLockActive(c, model));
      const expiries = lockedConns.map(c => getEarliestModelLockUntil(c) || c.rateLimitedUntil || c.unavailableUntil).filter(Boolean);
      if (quotaTracked) {
        connections.forEach((c) => {
          const blockedUntil = isPairBlocked(providerId, c.id, model);
          if (blockedUntil) expiries.push(new Date(blockedUntil).toISOString());
        });
      }
      const earliest = expiries.sort()[0] || null;
      if (earliest) {
        const earliestConn = lockedConns[0];
        log.warn("AUTH", `${provider} | all ${connections.length} accounts locked for ${model || "all"} (${formatRetryAfter(earliest)}) | lastError=${earliestConn?.lastError?.slice(0, 50)}`);
        return {
          allRateLimited: true,
          retryAfter: earliest,
          retryAfterHuman: formatRetryAfter(earliest),
          lastError: earliestConn?.lastError || null,
          lastErrorCode: earliestConn?.errorCode || null
        };
      }
      log.warn("AUTH", `${provider} | all ${connections.length} accounts unavailable`);
      return null;
    }

    const { healthy } = partitionByQuotaHealth(availableConnections, {
      thresholdPct: QUOTA_AVOID_THRESHOLD_PCT,
      maxAgeMs: QUOTA_SNAPSHOT_MAX_AGE_MS,
    });
    const selectionPool = healthy.length > 0 ? healthy : availableConnections;

    const settings = await getSettings();
    // Per-provider strategy overrides global setting
    const providerOverride = (settings.providerStrategies || {})[providerId] || {};
    const strategy = providerOverride.fallbackStrategy || settings.fallbackStrategy || "weighted";

    let connection;
    // Pin to preferred connection if specified and available
    if (preferredConnectionId) {
      connection = selectionPool.find((c) => c.id === preferredConnectionId);
      if (connection) {
        log.info("AUTH", `${provider} | pinned to ${connection.id?.slice(0, 8)} (${connection.name || connection.email || "unnamed"})`);
      }
    }
    if (connection) {
      // skip strategy
    } else if (strategy === "round-robin") {
      const stickyLimit = providerOverride.stickyRoundRobinLimit || settings.stickyRoundRobinLimit || 3;

      // Sort by lastUsed (most recent first) to find current candidate
      const byRecency = [...selectionPool].sort((a, b) => {
        if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
        if (!a.lastUsedAt) return 1;
        if (!b.lastUsedAt) return -1;
        return new Date(b.lastUsedAt) - new Date(a.lastUsedAt);
      });

      const current = byRecency[0];
      const currentCount = current?.consecutiveUseCount || 0;

      if (current && current.lastUsedAt && currentCount < stickyLimit) {
        // Stay with current account
        connection = current;
        // Update lastUsedAt and increment count (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: (connection.consecutiveUseCount || 0) + 1
        });
      } else {
        // Pick the least recently used (excluding current if possible)
        const sortedByOldest = [...selectionPool].sort((a, b) => {
          if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
          if (!a.lastUsedAt) return -1;
          if (!b.lastUsedAt) return 1;
          return new Date(a.lastUsedAt) - new Date(b.lastUsedAt);
        });

        connection = sortedByOldest[0];

        // Update lastUsedAt and reset count to 1 (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: 1
        });
      }
    } else if (strategy === "weighted") {
      const byRecency = [...selectionPool].sort((a, b) => {
        if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
        if (!a.lastUsedAt) return 1;
        if (!b.lastUsedAt) return -1;
        return new Date(b.lastUsedAt) - new Date(a.lastUsedAt);
      });
      const currentPickId = byRecency[0]?.lastUsedAt ? byRecency[0].id : null;

      const result = pickByScore(selectionPool, { currentPickId });
      connection = result.connection;

      // Persist lastUsedAt/consecutiveUseCount so the next call's currentPickId (and the
      // pickByScore tie-break) reflect the actual last pick (await to ensure persistence)
      const isSamePick = currentPickId && connection.id === currentPickId;
      await updateProviderConnection(connection.id, {
        lastUsedAt: new Date().toISOString(),
        consecutiveUseCount: isSamePick ? (connection.consecutiveUseCount || 0) + 1 : 1,
      });

      log.info("AUTH", `${provider} | weighted pick ${connection.id?.slice(0, 8)} | ${result.breakdown.reason}`);
    } else {
      // Default: fill-first (already sorted by priority in getProviderConnections)
      connection = selectionPool[0];
    }

    const resolvedProxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});

    return {
      authType: connection.authType,
      provider: providerId,
      model: model || null,
      apiKey: connection.apiKey,
      accessToken: connection.accessToken,
      refreshToken: connection.refreshToken,
      idToken: connection.idToken,
      expiresAt: connection.expiresAt,
      expiresIn: connection.expiresIn,
      lastRefreshAt: connection.lastRefreshAt,
      projectId: connection.projectId,
      connectionName: connection.displayName || connection.name || connection.email || connection.id,
      copilotToken: connection.providerSpecificData?.copilotToken,
      providerSpecificData: {
        ...(connection.providerSpecificData || {}),
        connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
        connectionProxyUrl: resolvedProxy.connectionProxyUrl,
        connectionNoProxy: resolvedProxy.connectionNoProxy,
        connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
        vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
      },
      connectionId: connection.id,
      // Include current status for optimization check
      testStatus: connection.testStatus,
      lastError: connection.lastError,
      // Pass full connection for clearAccountError to read modelLock_* keys
      _connection: connection
    };
  } finally {
    if (resolveMutex) resolveMutex();
  }
}

/**
 * Mark account+model as unavailable — locks modelLock_${model} in DB.
 * All errors (429, 401, 5xx, etc.) lock per model, not per account.
 * @param {string} connectionId
 * @param {number} status - HTTP status code from upstream
 * @param {string} errorText
 * @param {string|null} provider
 * @param {string|null} model - The specific model that triggered the error
 * @returns {{ shouldFallback: boolean, cooldownMs: number }}
 */
export async function markAccountUnavailable(connectionId, status, errorText, provider = null, model = null, resetsAtMs = null) {
  // Bare "noauth" = a fixed single no-auth connection (no pool rotation) — do
  // not fall back. `noauth:<poolId>` = an auto-rotate virtual pool connection —
  // fall back so chat.js's loop rotates to the next pool on failure.
  if (!connectionId || connectionId === "noauth") return { shouldFallback: false, cooldownMs: 0 };
  if (typeof connectionId === "string" && connectionId.startsWith("noauth:")) {
    const poolId = connectionId.slice("noauth:".length);
    // A virtual pool connection owns no providerConnections row, so its backoff
    // level lives on the proxyPools row. Reading it here is what lets repeated
    // failures escalate: passing a hardcoded 0 pinned every pool to the level-1
    // value (2s) forever, so a failing relay re-entered rotation seconds later
    // no matter how many times it had already failed.
    let poolBackoff = 0;
    let pool = null;
    if (poolId) {
      try {
        pool = await getProxyPoolById(poolId);
        // The escalation level is per-SCOPE. A provider-scoped fault escalates
        // the PROVIDER's level (the relay's own level must not climb because
        // one provider kept hitting a wall — another provider is using that
        // relay right now); a transport fault escalates the relay's level.
        // Inside a provider the level is per MODEL (the quota wall is).
        const prevEntry = provider ? pool?.providerParks?.[provider] : null;
        const providerLevel = model
          ? (prevEntry?.models?.[model]?.backoffLevel || 0)
          : (prevEntry?.backoffLevel || 0);
        poolBackoff = pool?.backoffLevel || 0;
        if (providerLevel > poolBackoff && provider) poolBackoff = providerLevel;
      } catch { /* unreadable row → treat as first failure */ }
    }
    const { shouldFallback: shouldRotate, cooldownMs, parkMs: rulePark, newBackoffLevel, modelError, parkScope } = checkFallbackError(status, errorText, poolBackoff);
    if (shouldRotate) {
      if (!poolId) return { shouldFallback: true, cooldownMs: cooldownMs || 0 };
      // 401/403 are identity verdicts about the CALLER's credentials for THIS
      // provider, not the relay's health — one relay serves every provider, so
      // parking it on openrouter's "Missing Authentication header" took the
      // opencode free models offline for 2min and then reported that 401 as
      // opencode's own cause (2026-10-25).
      // The relay's own faults (402/429 quota, 5xx, suspend) still park it.
      if (status === HTTP_STATUS.UNAUTHORIZED || status === HTTP_STATUS.FORBIDDEN) {
        log.debug("AUTH", `pool ${poolId} not parked [${status}] — caller credential verdict, relay untouched`);
        return { shouldFallback: true, cooldownMs: cooldownMs || 0 };
      }
      // A LOCAL failure never reached the upstream: the connection is missing
      // a piece of configuration. The relay is healthy, the next relay would
      // fail identically, and the client must not be told "all proxy pools
      // parked". Nothing is parked and nothing is rotated (observed live
      // 2026-10-25: `cloudflare-ai requires accountId in providerSpecificData`
      // parked relay1 AND cloudflare-relay for 30 s and took the whole pool
      // out of rotation).
      if (isLocalProviderError(errorText)) {
        log.warn("AUTH", `pool ${poolId} not parked [${status}] — local configuration error, relay untouched`);
        return { shouldFallback: false, cooldownMs: 0, localProviderError: true };
      }
      // Persist the failure on the pool row so pickVirtualNoAuthConnection
      // skips it for the cooldown window (relay-suspend rotation bug: without
      // this, the pool that just 503'd is picked again on the next request).
      // Suspend-class errors carry their own long parkMs — a relay whose host
      // suspended it for quota stays down for hours, so parking it for the
      // 5s hop cooldown would hand it straight back on the next request.
      //
      // A provider-reported wait wins over the hop cooldown when no rule
      // declares one: opencode's free tier states its whole daily window in
      // `retry-after` (76074s, observed live), and using the 5s cooldown made
      // the client retry into the same wall every few seconds. Capped so a
      // hostile or buggy header cannot park the provider indefinitely.
      const headerParkMs = resetsAtMs && resetsAtMs > Date.now()
        ? Math.min(resetsAtMs - Date.now(), MAX_RATE_LIMIT_COOLDOWN_MS)
        : 0;
      const parkMs = Math.max(rulePark || 0, headerParkMs) || (cooldownMs ?? TRANSIENT_COOLDOWN_MS);
      // Suspend-class rules return no newBackoffLevel, so the stored level is
      // carried over unchanged. That is intended: a quota window resets on the
      // host's own schedule, so a fixed park is the honest wait — doubling it
      // per failure would only push a recovered relay further out. The level
      // still belongs on the row so a later rate limit resumes escalating from
      // where it left off.
      const nextLevel = newBackoffLevel ?? poolBackoff;
      const parkError = typeof errorText === "string"
        ? (errorText.length > 300 ? errorText.slice(0, 297) + "…" : errorText)
        : String(status);
      // Awaited, not fire-and-forget: the caller rotates to the next pool the
      // moment this returns, and the park must be visible to that lookup. It
      // also keeps the log honest — announcing "parked" before the write lands
      // would report a park that may never have happened.
      // Unspecified scope parks the relay globally (pre-split behaviour): a
      // classifier that does not state its scope must not silently widen the
      // blast radius the other way.
      try {
        if (parkScope === "provider" && provider) {
          // The relay is healthy; THIS provider's quota/credentials through it
          // are not. Park the pair so the other providers sharing the relay
          // keep rotating (see providerParkOf).
          const parks = {};
          const nowMs = Date.now();
          for (const [pid, entry] of Object.entries(pool?.providerParks || {})) {
            // Drop lapsed entries so the JSON blob cannot grow forever. An
            // entry survives if EITHER its account-wide window or one of its
            // model windows is still open.
            const models = {};
            for (const [mid, mEntry] of Object.entries(entry.models || {})) {
              if (mEntry?.until && new Date(mEntry.until).getTime() > nowMs) models[mid] = mEntry;
            }
            const accountAlive = entry?.until && new Date(entry.until).getTime() > nowMs;
            if (!accountAlive && Object.keys(models).length === 0) continue;
            parks[pid] = { ...entry, models };
          }
          // The escalation level belongs to the PROVIDER's park, not to the
          // relay's transport backoff: the relay may be perfectly healthy and
          // another provider may be using it right now, so the relay's own
          // level must not climb because one provider kept hitting a wall.
          const prev = parks[provider] || {};
          const prevModels = prev.models || {};
          const prevProviderLevel = prev.backoffLevel || 0;
          const providerLevel = newBackoffLevel ?? prevProviderLevel;
          const until = new Date(nowMs + parkMs).toISOString();
          if (model) {
            // Model-scoped: the quota wall is per MODEL (see providerQuota.js).
            // A sibling model on the same relay keeps serving, so the
            // ACCOUNT-wide fields stay as they were — the provider entry is
            // only the container for the per-model entries.
            const prevModelLevel = prevModels[model]?.backoffLevel || 0;
            parks[provider] = {
              until: prev.until,
              status: prev.status,
              lastError: prev.lastError,
              backoffLevel: prevProviderLevel,
              models: {
                ...prevModels,
                [model]: {
                  until,
                  status,
                  lastError: parkError,
                  backoffLevel: newBackoffLevel ?? prevModelLevel,
                },
              },
            };
          } else {
            // No model (a credential-level failure): the whole provider is out
            // on this relay.
            parks[provider] = {
              until,
              status,
              lastError: parkError,
              backoffLevel: providerLevel,
              models: prevModels,
            };
          }
          await updateProxyPool(poolId, { providerParks: parks, updatedAt: new Date().toISOString() });
          log.warn("AUTH", `pool ${poolId} parked ${Math.round(parkMs / 1000)}s for ${provider}${model ? `/${model}` : ""} [${status}] — relay left in rotation for other providers`);
        } else {
          await updateProxyPool(poolId, {
            testStatus: "unavailable",
            lastError: parkError,
            unavailableUntil: new Date(Date.now() + parkMs).toISOString(),
            backoffLevel: nextLevel,
            updatedAt: new Date().toISOString(),
          });
          log.warn("AUTH", `pool ${poolId} parked ${Math.round(parkMs / 1000)}s [${status}] backoff=${nextLevel}`);
        }
      } catch (e) {
        // Logged at error, not warn: an unparked pool is handed straight back
        // on the next request, which is exactly the rotation loop this whole
        // path exists to stop. Under DB pressure the fix is silently inert, so
        // this needs to be loud enough to notice.
        log.error("AUTH", `pool ${poolId} NOT parked (${e.message}) — it stays in rotation and may keep failing`);
      }
      return { shouldFallback: true, cooldownMs: cooldownMs || 0 };
    }
    // Non-rotate 4xx (model error / noFallback): keep the pool, surface the
    // error. Propagate the real modelError flag so downstream doesn't mis-read
    // it as a quota/provider failure.
    return { shouldFallback: false, cooldownMs: 0, modelError: !!modelError };
  }
  const resolvedProvider = provider ? resolveProviderId(provider) : null;
  const connections = await getProviderConnections({ provider: resolvedProvider || provider });
  const conn = connections.find(c => c.id === connectionId);
  const backoffLevel = conn?.backoffLevel || 0;

  // A LOCAL failure (missing configuration) never reached the upstream. The
  // account is not unhealthy and the next one would fail identically, so
  // nothing is locked and nothing is rotated. Same rule as the pool branch
  // above — see isLocalProviderError.
  if (isLocalProviderError(errorText)) {
    log.warn("AUTH", `account not locked [${status}] — local configuration error`);
    return { shouldFallback: false, cooldownMs: 0, localProviderError: true };
  }

  // Provider-specific precise cooldown (e.g. codex usage_limit_reached resets_at) overrides backoff
  const effectiveProvider = resolvedProvider || (conn?.provider ? resolveProviderId(conn.provider) : null);
  const hasExplicitReset = Boolean(resetsAtMs && resetsAtMs > Date.now());
  let shouldFallback, cooldownMs, parkMs, newBackoffLevel, modelError;
  if (hasExplicitReset) {
    shouldFallback = true;
    cooldownMs = Math.min(resetsAtMs - Date.now(), MAX_RATE_LIMIT_COOLDOWN_MS);
    newBackoffLevel = 0;
  } else {
    ({ shouldFallback, cooldownMs, parkMs, newBackoffLevel, modelError } = checkFallbackError(status, errorText, backoffLevel));
    if (parkMs && parkMs > (cooldownMs || 0)) {
      cooldownMs = parkMs;
    }
  }
  if ((effectiveProvider === "antigravity" || effectiveProvider === "ag") && status === HTTP_STATUS.FORBIDDEN) {
    const minAg403Ms = ACCOUNT_RESTRICTION_PATTERNS.test(typeof errorText === "string" ? errorText : "")
      ? ACCOUNT_VALIDATION_PARK_MS
      : ANTIGRAVITY_PERMISSION_COOLDOWN_MS;
    cooldownMs = Math.max(cooldownMs || 0, minAg403Ms);
    shouldFallback = true;
  }
  if (
    (effectiveProvider === "antigravity" || effectiveProvider === "ag") &&
    status === HTTP_STATUS.RATE_LIMITED &&
    !hasExplicitReset &&
    shouldFallback
  ) {
    const minAg429Ms = Number.isFinite(ANTIGRAVITY_429_MIN_COOLDOWN_MS) ? ANTIGRAVITY_429_MIN_COOLDOWN_MS : 60_000;
    const ceilingMs = Math.max(MAX_RATE_LIMIT_COOLDOWN_MS || 30 * 60 * 1000, parkMs || 0);
    cooldownMs = Math.min(Math.max(cooldownMs || 0, minAg429Ms), ceilingMs);
  }
  if (!shouldFallback) return { shouldFallback: false, cooldownMs: 0, modelError: !!modelError };

  const reason = typeof errorText === "string" ? errorText.slice(0, 100) : "Provider error";
  // OpenCode's free-tier quota wall ("FreeUsageLimitError: Free usage limit
  // reached") is per-MODEL, not account-wide — see providerQuota.js and the
  // pool branch at line 764. Locking modelLock___all here takes every sibling
  // free model on a saved BYOK key offline for 30m and forces traffic onto the
  // anonymous Public pool.
  //
  // opencode-go is the same story with a different split: its `-free` ids draw
  // on the ROLLING window while the paid ids draw on MONTHLY. Live 2026-11-30,
  // a paid model hitting the monthly wall locked the account, and
  // `ocg/hy4-flash-free` then answered "all 1 accounts locked" for ~28 minutes
  // without ever reaching upstream — a direct call with the same key answered
  // 200 (rolling was at 0%). A quota 429 there is therefore never account-wide.
  const isPerModelQuota429 = status === 429 && Boolean(model) && (
    resolvedProvider === "opencode" || resolvedProvider === "opencode-go" ||
    /FreeUsageLimitError/i.test(errorText || "")
  );
  const isAccountLevel = status === 402 || status === 403 ||
    (status === 429 && !isPerModelQuota429 && /quota|limit|credit|balance|allowance|capacity/i.test(errorText || ""));
  const lockUpdate = buildModelLockUpdate(model, cooldownMs, isAccountLevel);

  await updateProviderConnection(connectionId, {
    ...lockUpdate,
    testStatus: "unavailable",
    lastError: reason,
    errorCode: status,
    lastErrorAt: new Date().toISOString(),
    backoffLevel: newBackoffLevel ?? backoffLevel
  });

  const lockKey = Object.keys(lockUpdate)[0];
  const connName = conn?.displayName || conn?.name || conn?.email || connectionId.slice(0, 8);
  log.warn("AUTH", `${connName} locked ${lockKey} for ${Math.round(cooldownMs / 1000)}s [${status}]`);

  if (provider && status && reason) {
    console.error(`❌ ${provider} [${status}]: ${reason}`);
  }

  return { shouldFallback: true, cooldownMs };
}

/**
 * Clear account error status on successful request.
 * - Clears modelLock_${model} (the model that just succeeded)
 * - Lazy-cleans any other expired modelLock_* keys
 * - Resets error state only if no active locks remain
 * @param {string} connectionId
 * @param {object} currentConnection - credentials object (has _connection) or raw connection
 * @param {string|null} model - model that succeeded
 */
export async function clearAccountError(connectionId, currentConnection, model = null) {
  if (!connectionId || connectionId === "noauth") return;
  // Virtual pool connection: health state lives on the proxyPools row, not in
  // providerConnections (there is no row to update there). Reset it on success
  // so a recovered relay restarts from a clean backoff level instead of
  // inheriting the last failure's escalation.
  if (connectionId.startsWith("noauth:")) {
    const poolId = connectionId.slice("noauth:".length);
    if (!poolId) return;
    try {
      const pool = await getProxyPoolById(poolId);
      if (!pool) return;
      // A success through this relay proves BOTH its transport health and this
      // provider's quota/credential health through it — so clear both. Other
      // providers' parks on the same relay are untouched: one provider
      // answering does not prove anything about a different provider's quota.
      // Within the provider, only the model that succeeded is cleared: the
      // quota wall is per model. An account-wide park (no model entries) is
      // cleared by any success of that provider.
      const provider = currentConnection?.provider || null;
      const parks = { ...(pool.providerParks || {}) };
      let hadProviderPark = false;
      const entry = provider ? parks[provider] : null;
      if (entry) {
        const modelEntries = entry.models || {};
        const hasModelEntries = Object.keys(modelEntries).length > 0;
        if (hasModelEntries) {
          // Per-model park: only the model that succeeded is cleared. The
          // account-wide window (if any) stays until it lapses on its own.
          if (model && modelEntries[model]) {
            const models = { ...modelEntries };
            delete models[model];
            hadProviderPark = true;
            const accountAlive = entry.until && new Date(entry.until).getTime() > Date.now();
            if (Object.keys(models).length === 0 && !accountAlive) delete parks[provider];
            else parks[provider] = { ...entry, models };
          }
        } else {
          // Account-wide park: any success of this provider clears it.
          delete parks[provider];
          hadProviderPark = true;
        }
      }
      const hadTransportPark = !!(pool.testStatus === "unavailable" || pool.lastError || pool.unavailableUntil || pool.backoffLevel);
      if (!hadProviderPark && !hadTransportPark) return;
      await updateProxyPool(poolId, {
        ...(hadTransportPark
          ? { testStatus: "active", lastError: null, unavailableUntil: null, backoffLevel: 0 }
          : {}),
        ...(hadProviderPark ? { providerParks: parks } : {}),
        updatedAt: new Date().toISOString(),
      });
    } catch (e) {
      log.warn("AUTH", `failed to clear pool ${poolId} health state: ${e.message}`);
    }
    return;
  }
  const conn = currentConnection._connection || currentConnection;
  const now = Date.now();
  const allLockKeys = Object.keys(conn).filter(k => k.startsWith("modelLock_"));

  if (!conn.testStatus && !conn.lastError && allLockKeys.length === 0) return;

  // Keys to clear: current model's lock + all expired locks
  const keysToClear = allLockKeys.filter(k => {
    if (model && k === `modelLock_${model}`) return true; // succeeded model
    if (model && k === "modelLock___all") return true;    // account-level lock
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() <= now;   // expired
  });

  if (keysToClear.length === 0 && conn.testStatus !== "unavailable" && !conn.lastError) return;

  // Check if any active locks remain after clearing
  const remainingActiveLocks = allLockKeys.filter(k => {
    if (keysToClear.includes(k)) return false;
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() > now;
  });

  const clearObj = Object.fromEntries(keysToClear.map(k => [k, null]));

  // Only reset error state if no active locks remain
  if (remainingActiveLocks.length === 0) {
    Object.assign(clearObj, { testStatus: "active", lastError: null, lastErrorAt: null, backoffLevel: 0 });
  }

  await updateProviderConnection(connectionId, clearObj);
}

/**
 * Extract API key from request headers
 */
export function extractApiKey(request) {
  // Check Authorization header first
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    return authHeader.slice(7);
  }

  // Check Anthropic x-api-key header
  const xApiKey = request.headers.get("x-api-key");
  if (xApiKey) {
    return xApiKey;
  }

  return null;
}

/**
 * Validate API key (optional - for local use can skip)
 */
export async function isValidApiKey(apiKey) {
  if (!apiKey) return false;
  return await validateApiKey(apiKey);
}
