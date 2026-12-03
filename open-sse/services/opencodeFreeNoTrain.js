/**
 * Live-refreshed zero-training free models catalog for OpenCode Go & OpenCode Zen.
 *
 * Fetches the public model metadata endpoints directly:
 *   - https://opencode.ai/inference/go/v1/models (exposes `go.training`, `go.zdr`, `cost`)
 *   - https://opencode.ai/zen/v1/models          (exposes `cost`, `limit`, `capabilities`)
 *
 * Privacy policy (fail-closed):
 *   - `opencode-go`: include ONLY chat models with price === 0 AND strict
 *     `go.training === false` AND not named `*contributor*`. Paid Go models and
 *     free contributor models (`iceman-contributor-free`, `beam-contributor`) are excluded.
 *   - `opencode` (Zen): include ONLY chat models with price === 0, not flagged
 *     with `training === true`, and either carrying an explicit `training === false`
 *     metadata flag or listed on the verified zero-retention allowlist from
 *     https://opencode.ai/docs/zen (`hy4-flash-free`, `deepseek-v4.1-flash-free`).
 *
 * Refresh behavior:
 *   - 5-minute TTL cache + in-flight request deduplication.
 *   - Force-refreshed by modelSyncScheduler ticks and refreshed on demand when
 *     cache expires.
 *   - Fail-open on transient network outage: preserves the last good snapshot if
 *     available, else falls back to verified live-registered Zen zero-retention IDs.
 */

import { PROVIDERS } from "../config/providers.js";
import { registerDynamicCapabilitiesScoped } from "../providers/capabilities.js";

export const OPENCODE_GO_CATALOG_URL = "https://opencode.ai/inference/go/v1/models";
export const OPENCODE_ZEN_CATALOG_URL = "https://opencode.ai/zen/v1/models";
export const OPENCODE_FREE_NOTRAIN_CACHE_TTL_MS = 5 * 60 * 1000;
export const OPENCODE_FREE_NOTRAIN_NEG_CACHE_TTL_MS = 30 * 1000;
const FETCH_TIMEOUT_MS = 6_000;
const MAX_MODELS = 500;

/**
 * Free models documented as zero-retention / no-training on https://opencode.ai/docs/zen.
 * Checked fail-closed: an upstream entry still has to be active, chat-typed,
 * zero-cost, and not marked `training: true`.
 */
export const OPENCODE_ZEN_VERIFIED_NO_TRAIN_FREE = new Set([
  "hy4-flash-free",
  "deepseek-v4.1-flash-free",
]);

export const OPENCODE_FREE_NOTRAIN_COMBO_NAMES = new Set([
  "auto/opencode-free-notrain",
  "auto/opencode-go-free",
  "auto/oc-free-notrain",
]);

let cached = null; // { expiresAt, models, entries } | null
let negCachedUntil = 0;
let inflight = null;

function readPrice(field) {
  if (typeof field === "number" && Number.isFinite(field)) return field;
  if (
    field &&
    typeof field === "object" &&
    typeof field.price === "number" &&
    Number.isFinite(field.price)
  ) {
    return field.price;
  }
  return null;
}

function isZeroCostChatModel(m) {
  if (!m || typeof m !== "object") return false;
  const id = typeof m.id === "string" ? m.id.trim() : "";
  if (!id || id.length > 256) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1F\x7F]/.test(id)) return false;
  if (m.type != null && m.type !== "chat") return false;
  const textCost = m.cost?.text;
  const inputPrice = readPrice(textCost?.input);
  const outputPrice = readPrice(textCost?.output);
  return inputPrice === 0 && outputPrice === 0;
}

function extractEntryMetadata(provider, m) {
  const id = m.id.trim();
  const contextWindow =
    typeof m.limit?.context === "number" && Number.isFinite(m.limit.context) && m.limit.context > 0
      ? m.limit.context
      : 0;
  const maxOutput =
    typeof m.limit?.output === "number" && Number.isFinite(m.limit.output) && m.limit.output > 0
      ? m.limit.output
      : 0;
  const vision = Array.isArray(m.modalities?.input)
    ? m.modalities.input.some((mod) => typeof mod === "string" && mod.startsWith("image"))
    : undefined;
  const reasoningCap = m.capabilities?.reasoning;
  const reasoning =
    typeof reasoningCap === "boolean"
      ? reasoningCap
      : typeof reasoningCap?.supported === "boolean"
        ? reasoningCap.supported
        : undefined;
  const toolsCap = m.capabilities?.tools;
  const tools =
    typeof toolsCap === "boolean"
      ? toolsCap
      : typeof toolsCap?.supported === "boolean"
        ? toolsCap.supported
        : undefined;

  return {
    ref: `${provider}/${id}`,
    provider,
    id,
    contextWindow,
    maxOutput,
    ...(typeof vision === "boolean" ? { vision } : {}),
    ...(typeof reasoning === "boolean" ? { reasoning } : {}),
    ...(typeof tools === "boolean" ? { tools } : {}),
  };
}

/**
 * Parse OpenCode Go catalog entries into free, strict non-training chat models.
 */
export function parseOpenCodeGoFreeNoTrain(json) {
  const data = Array.isArray(json?.data) ? json.data : [];
  const entries = [];
  const seen = new Set();

  for (const m of data.slice(0, MAX_MODELS)) {
    if (!isZeroCostChatModel(m)) continue;
    const id = m.id.trim();
    if (/contributor/i.test(id)) continue;
    if (m.go?.training !== false) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    entries.push(extractEntryMetadata("opencode-go", m));
  }

  return entries;
}

/**
 * Parse OpenCode Zen catalog entries into free, verified zero-training chat models.
 */
export function parseOpenCodeZenFreeNoTrain(json) {
  const data = Array.isArray(json?.data) ? json.data : [];
  const entries = [];
  const seen = new Set();

  for (const m of data.slice(0, MAX_MODELS)) {
    if (!isZeroCostChatModel(m)) continue;
    const id = m.id.trim();
    if (/contributor/i.test(id)) continue;
    if (m.zen?.training === true || m.privacy?.training === true || m.go?.training === true) {
      continue;
    }
    const explicitNoTrain = m.zen?.training === false || m.privacy?.training === false;
    if (!explicitNoTrain && !OPENCODE_ZEN_VERIFIED_NO_TRAIN_FREE.has(id)) {
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    entries.push(extractEntryMetadata("opencode", m));
  }

  return entries;
}

/**
 * Sort combined entries (highest context first, Go entries before Zen at equal
 * context) and deduplicate by `provider/id`.
 */
export function mergeOpenCodeFreeNoTrainEntries(goEntries = [], zenEntries = []) {
  const combined = [...goEntries, ...zenEntries];
  const deduped = [];
  const seen = new Set();
  for (const entry of combined) {
    if (!entry?.ref || seen.has(entry.ref)) continue;
    seen.add(entry.ref);
    deduped.push(entry);
  }
  deduped.sort((a, b) => {
    const cwDiff = (b.contextWindow || 0) - (a.contextWindow || 0);
    if (cwDiff !== 0) return cwDiff;
    if (a.provider !== b.provider) {
      return a.provider === "opencode-go" ? -1 : 1;
    }
    return a.ref.localeCompare(b.ref);
  });
  return deduped;
}

/** Sync reader of currently cached live models (`null` before any fetch). */
export function getOpenCodeFreeNoTrainSnapshot() {
  return cached ? [...cached.models] : null;
}

/**
 * Sync cold-start offline fallback when live fetch hasn't populated yet.
 * Intersects with static PROVIDERS.opencode.models so retired IDs never leak.
 */
export function getFallbackOpenCodeFreeNoTrainModels() {
  const staticModels = PROVIDERS?.opencode?.models;
  const staticSet = Array.isArray(staticModels)
    ? new Set(staticModels.map((m) => (typeof m === "string" ? m : m?.id)).filter(Boolean))
    : null;
  const out = [];
  for (const id of OPENCODE_ZEN_VERIFIED_NO_TRAIN_FREE) {
    if (!staticSet || staticSet.has(id)) {
      out.push(`opencode/${id}`);
    }
  }
  return out;
}

/** Reset module cache/inflight state (tests only). */
export function resetOpenCodeFreeNoTrainForTests() {
  cached = null;
  negCachedUntil = 0;
  inflight = null;
}

async function fetchJsonWithTimeout(url, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      headers: { Accept: "application/json", "User-Agent": "888router" },
      signal: controller.signal,
    });
    if (!res?.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Refresh the live OpenCode Go + Zen free zero-training catalog if expired or forced.
 * Never performs live network I/O under Vitest unless `fetchImpl` is injected.
 */
export async function ensureOpenCodeFreeNoTrainFresh({
  force = false,
  fetchImpl = null,
  now = Date.now(),
} = {}) {
  if (!fetchImpl && process.env.VITEST) {
    return cached ? [...cached.models] : null;
  }
  if (!force && cached && now < cached.expiresAt) {
    return [...cached.models];
  }
  if (!force && now < negCachedUntil) {
    return cached ? [...cached.models] : null;
  }
  if (inflight) {
    return inflight;
  }

  const doFetch = fetchImpl || fetch;
  inflight = (async () => {
    try {
      const [goRes, zenRes] = await Promise.allSettled([
        fetchJsonWithTimeout(OPENCODE_GO_CATALOG_URL, doFetch),
        fetchJsonWithTimeout(OPENCODE_ZEN_CATALOG_URL, doFetch),
      ]);
      const goJson = goRes.status === "fulfilled" ? goRes.value : null;
      const zenJson = zenRes.status === "fulfilled" ? zenRes.value : null;

      if (!goJson && !zenJson) {
        negCachedUntil = Date.now() + OPENCODE_FREE_NOTRAIN_NEG_CACHE_TTL_MS;
        return cached ? [...cached.models] : null;
      }

      // Preserve prior provider entries if one of the two endpoints had a transient outage
      const prevGoEntries = cached?.entries?.filter((e) => e.provider === "opencode-go") || [];
      const prevZenEntries = cached?.entries?.filter((e) => e.provider === "opencode") || [];

      const goEntries = goJson ? parseOpenCodeGoFreeNoTrain(goJson) : prevGoEntries;
      const zenEntries = zenJson ? parseOpenCodeZenFreeNoTrain(zenJson) : prevZenEntries;
      const entries = mergeOpenCodeFreeNoTrainEntries(goEntries, zenEntries);

      for (const entry of entries) {
        const caps = {
          ...(entry.contextWindow ? { contextWindow: entry.contextWindow } : {}),
          ...(entry.maxOutput ? { maxOutput: entry.maxOutput } : {}),
          ...(typeof entry.vision === "boolean" ? { vision: entry.vision } : {}),
          ...(typeof entry.reasoning === "boolean" ? { reasoning: entry.reasoning } : {}),
          ...(typeof entry.tools === "boolean" ? { tools: entry.tools } : {}),
        };
        if (Object.keys(caps).length > 0) {
          registerDynamicCapabilitiesScoped(entry.provider, entry.id, caps);
        }
      }

      const models = entries.map((e) => e.ref);
      cached = {
        expiresAt: Date.now() + OPENCODE_FREE_NOTRAIN_CACHE_TTL_MS,
        models,
        entries,
      };
      negCachedUntil = 0;
      return [...models];
    } catch {
      negCachedUntil = Date.now() + OPENCODE_FREE_NOTRAIN_NEG_CACHE_TTL_MS;
      return cached ? [...cached.models] : null;
    } finally {
      inflight = null;
    }
  })();

  return inflight;
}
