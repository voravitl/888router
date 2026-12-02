import { PROVIDER_MODELS, PROVIDER_ID_TO_ALIAS, getModelKind } from "@/shared/constants/models";
import {
  AI_PROVIDERS,
  ALIAS_TO_ID,
  getProviderAlias,
  isAnthropicCompatibleProvider,
  isOpenAICompatibleProvider,
} from "@/shared/constants/providers";
import { getProviderConnections, getCombos, getCustomModels, getModelAliases } from "@/lib/localDb";
import { AUTO_COMBO_TEMPLATES } from "open-sse/services/autoCombo/builtinCatalog.js";
import { resolveVirtualAutoCombo, filterAutoComboModelsByRuntime } from "open-sse/services/autoCombo/virtualFactory.js";
import { ensureOpenCodeFreeNoTrainFresh } from "open-sse/services/opencodeFreeNoTrain.js";
import { getAllModelDynamicCapabilities } from "@/lib/db";
import { registerDynamicCapabilitiesScoped } from "open-sse/providers/capabilities.js";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import { resolveKiroModels } from "open-sse/services/kiroModels.js";
import { resolveKimchiModels } from "open-sse/services/kimchiModels.js";
import { resolveQoderModels } from "open-sse/services/qoderModels.js";
import { resolveCopilotModels } from "open-sse/services/copilotModels.js";
import { resolveClinepassModels } from "open-sse/services/clinepassModels.js";
import { OllamaService } from "@/lib/oauth/services/ollama";
import REGISTRY from "open-sse/providers/registry/index.js";
import { updateProviderCredentials, refreshGoogleToken } from "@/sse/services/tokenRefresh";
import { ANTIGRAVITY_IDE_USER_AGENT, ANTIGRAVITY_IDE_VERSION, ANTIGRAVITY_OAUTH_CLIENT } from "open-sse/providers/shared.js";
import { isAntigravityHiddenModel, parseAntigravityLiveModels } from "open-sse/providers/models/helpers.js";
import { PROVIDERS } from "open-sse/config/providers.js";
import { capabilitiesFromServiceKind, DEFAULT_CAPABILITIES, getCapabilitiesForModel, resolveKnownContextWindow, resolveKnownLimits } from "open-sse/providers/capabilities.js";
import { MODELS_LIVE_FETCH_TIMEOUT_MS } from "open-sse/config/runtimeConfig.js";
import { toClaudeCodeModelId } from "@/shared/utils/claudeCodeModelId";
import { normalizeUpstreamModel, collectNormalizedCapabilities } from "open-sse/services/upstreamModelNormalizer.js";

/**
 * Bound one live-catalog fetch so a single slow upstream cannot hold the whole
 * /v1/models response. Most resolvers have no timeout of their own, and the
 * provider loop is concurrent, so without this the endpoint's latency is the
 * MAX over upstreams rather than a ceiling we control. A provider that misses
 * the budget falls back to its static list — a slightly stale catalogue beats
 * an endpoint that hangs.
 *
 * The timer is cleared on settle and the loser's rejection is swallowed, so a
 * late failure from an abandoned fetch never surfaces as an unhandled rejection.
 */
function withLiveFetchTimeout(promise, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} live model fetch timed out after ${MODELS_LIVE_FETCH_TIMEOUT_MS}ms`)),
      MODELS_LIVE_FETCH_TIMEOUT_MS,
    );
  });
  // Hand the original promise a no-op catch so an abandoned fetch that later
  // rejects is not an unhandled rejection. This is a side branch; the value
  // still handed to Promise.race is `promise` itself.
  promise.catch(() => {});
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** First finite, positive number among the candidates — else undefined. */
function firstKnownNumber(...candidates) {
  for (const value of candidates) {
    if (Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

// Per-provider live model resolvers. Each receives a connection record and
// returns { models: [{ id, name? }, ...] } | null on failure.
// Adding a provider here makes /v1/models prefer the live catalog for it.
const LIVE_MODEL_RESOLVERS = {
  kiro: async (conn) => {
    const result = await resolveKiroModels({
      connectionId: conn.id,
      authType: conn.authType,
      accessToken: conn.accessToken,
      refreshToken: conn.refreshToken,
      expiresAt: conn.expiresAt,
      tokenExpiresAt: conn.tokenExpiresAt,
      providerSpecificData: conn.providerSpecificData || {}
    }, {
      log: console,
      onCredentialsRefreshed: (refreshed) => updateProviderCredentials(conn.id, {
        ...refreshed,
        existingProviderSpecificData: conn.providerSpecificData || {},
      }),
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  qoder: async (conn) => {
    const result = await resolveQoderModels({
      accessToken: conn.accessToken,
      refreshToken: conn.refreshToken,
      email: conn.email,
      displayName: conn.displayName,
      providerSpecificData: conn.providerSpecificData || {}
    });
    if (!result?.models?.length) return null;
    return {
      models: result.models.map((m) => ({ id: m.id, name: m.name })),
    };
  },
  kimchi: async (conn) => {
    const result = await resolveKimchiModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
      providerSpecificData: conn.providerSpecificData || {}
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  github: async (conn) => {
    const result = await resolveCopilotModels({
      accessToken: conn.accessToken,
      refreshToken: conn.refreshToken,
      providerSpecificData: conn.providerSpecificData || {}
    }, {
      log: console,
      onCredentialsRefreshed: async (refreshed) => {
        await updateProviderCredentials(conn.id, {
          copilotToken: refreshed.copilotToken,
          copilotTokenExpiresAt: refreshed.copilotTokenExpiresAt,
          existingProviderSpecificData: conn.providerSpecificData || {},
        });
      },
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  clinepass: async (conn) => {
    const result = await resolveClinepassModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  // Ollama Cloud — `listAvailableModels` returns the live cloud catalog from
  // https://ollama.com/api/tags. The static registry only seeds 7 models
  // (see open-sse/providers/registry/ollama.js), so without this resolver the
  // /v1/models response + Add Model to Combo dropdown only show the seed set.
  // We accept either an apiKey (static-key Ollama Cloud) or an accessToken
  // (OAuth) — the service accepts both.
  ollama: async (conn) => {
    const apiKey = conn?.apiKey || conn?.accessToken;
    if (!apiKey) return null;
    try {
      const svc = new OllamaService();
      const list = await svc.listAvailableModels(apiKey);
      const models = (list || []).map((m) => ({ id: m.id, name: m.name || m.id }));
      return models.length ? { models } : null;
    } catch {
      return null;
    }
  },
  // OpenCode Go — public paid catalog via open-sse/services/opencodeGoModels.js
  // (Bearer public, never the user key; 8s timeout; strict schema; 10-min
  // cache + in-flight dedup; fail-open to null so the static seed serves).
  // Live ids carry no supportedFormats — they route openai-only by the
  // chatCore guard; the static seed stays the transport-capability truth.
  "opencode-go": async () => {
    try {
      const { resolveOpenCodeGoModels } = await import("open-sse/services/opencodeGoModels.js");
      const result = await resolveOpenCodeGoModels();
      // Normalize the live catalog before the DB snapshot is hydrated so a
      // fresh model's vision/pdf/maxOutput/reasoning are accurate even when
      // no synced row exists yet. Lift the canonical fields into `capabilities`
      // too — that is the sub-object /v1/models actually reads.
      return result?.models?.length ? {
        models: result.models.map((m) => {
          const normalized = normalizeUpstreamModel("opencode-go", m);
          return {
            ...normalized,
            capabilities: { ...(m.capabilities || {}), ...collectNormalizedCapabilities(normalized) },
          };
        }),
      } : null;
    } catch {
      return null;
    }
  },
  // Generic OpenAI-compatible resolver for every provider whose registry entry
  // sets `modelsFetcher.type === "openai"`: bai, venice, gmi, vercel-ai-gateway,
  // perplexity-agent, nousresearch, tokenrouter. Hits `modelsFetcher.url`
  // directly with the connection's `apiKey` as a bearer, parses the standard
  // `{ data: [{ id, ... }] }` shape, and surfaces every model id the upstream
  // exposes — so newly-released models appear in /v1/models and the Add Model
  // to Combo dropdown without any provider-specific wiring.
  "__openai-generic__": async (conn, providerId) => {
    const entry = REGISTRY.find((r) => r.id === providerId);
    const fetcher = entry?.modelsFetcher;
    if (!fetcher || fetcher.type !== "openai") return null;
    const apiKey = conn?.apiKey;
    if (!apiKey) return null;
    try {
      const res = await fetch(fetcher.url, {
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        // Abort the socket, not just the race — without this a half-open
        // upstream keeps the connection (and its socket) alive long after the
        // route has already fallen back to the static list.
        signal: AbortSignal.timeout(MODELS_LIVE_FETCH_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      const json = await res.json();
      const data = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
      const models = data
        .map((m) => {
          if (!m || typeof m !== "object" || typeof m.id !== "string" || !m.id.trim()) return null;
          const normalized = normalizeUpstreamModel(providerId, m);
          const existingCaps = (m.capabilities && typeof m.capabilities === "object" && !Array.isArray(m.capabilities))
            ? m.capabilities
            : {};
          return {
            ...normalized,
            name: normalized.name || normalized.display_name || normalized.id,
            capabilities: { ...existingCaps, ...collectNormalizedCapabilities(normalized) },
          };
        })
        .filter(Boolean);
      return models.length ? { models } : null;
    } catch {
      return null;
    }
  },
  antigravity: async (conn) => {
    const GEMINI_CLI_MODELS_URL = "https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels";
    let token = conn.accessToken;
    const projectId = conn.projectId || conn.providerSpecificData?.projectId;
    const body = projectId ? { project: projectId } : {};
    const doFetch = async (tk) => {
      const urls = [
        "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
        GEMINI_CLI_MODELS_URL,
      ];
      for (const url of urls) {
        try {
          const res = await fetch(url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${tk}`,
              "User-Agent": ANTIGRAVITY_IDE_USER_AGENT,
              "X-Client-Name": "antigravity",
              "X-Client-Version": ANTIGRAVITY_IDE_VERSION,
            },
            body: JSON.stringify(body),
          });
          if (res.ok || res.status === 401) return res;
        } catch {}
      }
      return fetch(urls[0], {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tk}`,
          "User-Agent": ANTIGRAVITY_IDE_USER_AGENT,
          "X-Client-Name": "antigravity",
          "X-Client-Version": ANTIGRAVITY_IDE_VERSION,
        },
        body: JSON.stringify(body),
      });
    };
    let res = await doFetch(token).catch(() => null);
    if (res && res.status === 401 && conn.refreshToken) {
      const refreshed = await refreshGoogleToken(
        conn.refreshToken,
        ANTIGRAVITY_OAUTH_CLIENT.clientId,
        ANTIGRAVITY_OAUTH_CLIENT.clientSecret
      ).catch(() => null);
      if (refreshed?.accessToken) {
        token = refreshed.accessToken;
        await updateProviderCredentials(conn.id, { accessToken: token }).catch(() => {});
        res = await doFetch(token).catch(() => null);
      }
    }
    if (!res?.ok) return null;
    const data = await res.json().catch(() => null);
    const parsed = parseAntigravityLiveModels(data, PROVIDERS.antigravity?.models);
    return parsed.length ? { models: parsed } : null;
  }
};

const parseOpenAIStyleModels = (data) => {
  if (Array.isArray(data)) return data;
  return data?.data || data?.models || data?.results || [];
};

// Matches provider IDs that are upstream/cross-instance connections (contain a UUID suffix)
const UPSTREAM_CONNECTION_RE = /[-_][0-9a-f]{8,}$/i;

// LLM kind sentinel — combos/models with no explicit kind default to LLM
const LLM_KIND = "llm";

// Map per-model `type` field (in PROVIDER_MODELS) to service kind.
// Models without `type` are treated as LLM.
const MODEL_TYPE_TO_KIND = {
  image: "image",
  video: "video",
  music: "music",
  tts: "tts",
  embedding: "embedding",
  stt: "stt",
  imageToText: "imageToText",
};

// Parse combo member ref: "alias/modelId" or bare "modelId" (slashless).
function parseComboModelRef(ref) {
  if (typeof ref !== "string" || !ref.trim()) return null;
  const trimmed = ref.trim();
  if (trimmed.includes("/")) {
    const slash = trimmed.indexOf("/");
    const alias = trimmed.slice(0, slash);
    const modelId = trimmed.slice(slash + 1);
    return { providerId: ALIAS_TO_ID[alias] || alias, modelId };
  }
  return { providerId: "", modelId: trimmed };
}

// Resolve context_window for a combo = MIN across member models, derived
// automatically from the members (never a hardcoded number). Every member must
// be able to serve the conversation, so the smallest one is the ceiling.
// 0.15.221 advertised the MAX so a big request could reach the 1M member; in
// practice that let Claude Code sessions grow to 500k-990k tokens and resend
// the whole history every turn (2026-11-03: 523M input tokens on one key in a
// day). `handleComboChat` now enforces the same MIN at request time, so the
// advertised number and the served number agree.
// undefined if no member is known to the catalog.
// Truly unknown members (no PROVIDER/MODEL/PATTERN match) are excluded so they don't
// fabricate the DEFAULT floor; a real 200k member is honoured.
// Callers MUST NOT re-apply || 200000 on the HTTP surface — omit fields when undefined.
export function resolveComboContextWindow(combo) {
  if (!Array.isArray(combo?.models) || combo.models.length === 0) return undefined;
  let min = Infinity;
  for (const ref of combo.models) {
    const parsed = parseComboModelRef(ref);
    if (!parsed) continue;
    const cw = resolveKnownContextWindow(parsed.providerId, parsed.modelId);
    if (cw && cw < min) min = cw;
  }
  return min === Infinity ? undefined : min;
}

// Min known maxOutput across combo members (only when member is catalog-known).
// undefined when no member is known — omit max_tokens rather than invent 128k.
export function resolveComboMaxOutput(combo) {
  if (!Array.isArray(combo?.models) || combo.models.length === 0) return undefined;
  let min = Infinity;
  for (const ref of combo.models) {
    const parsed = parseComboModelRef(ref);
    if (!parsed) continue;
    // Only trust maxOutput when the model is known to the context catalog
    // (avoids getCapabilitiesForModel DEFAULT floor for unknown members).
    if (!resolveKnownContextWindow(parsed.providerId, parsed.modelId)) continue;
    const caps = getCapabilitiesForModel(parsed.providerId, parsed.modelId);
    const mo = caps?.maxOutput;
    if (mo && mo < min) min = mo;
  }
  return min === Infinity ? undefined : min;
}

const COMBO_INTERSECT_CAP_FLAGS = ["vision", "pdf", "audioInput", "videoInput", "reasoning", "search"];

/**
 * Compute conservative capability intersection across catalog-known LLM combo members.
 * Unknown members are skipped so they never fabricate default capability flags.
 */
export function resolveComboCapabilities(combo) {
  if (!combo || (combo?.kind ?? LLM_KIND) !== LLM_KIND) return {};
  if (!Array.isArray(combo?.models) || combo.models.length === 0) return {};
  const knownCaps = [];
  for (const ref of combo.models) {
    const parsed = parseComboModelRef(ref);
    if (!parsed || !resolveKnownContextWindow(parsed.providerId, parsed.modelId)) continue;
    knownCaps.push(getCapabilitiesForModel(parsed.providerId, parsed.modelId));
  }
  if (knownCaps.length === 0) return {};
  const out = {};
  for (const flag of COMBO_INTERSECT_CAP_FLAGS) {
    out[flag] = knownCaps.every((c) => c?.[flag] === true);
  }
  return out;
}

/** Collect active canonical provider IDs and aliases (including noAuth+hasFree when DB has connections). */
export function collectActiveProviders(connections = []) {
  const active = new Set();
  for (const conn of connections) {
    if (!conn || conn.isActive === false || !conn.provider) continue;
    active.add(conn.provider);
    active.add(ALIAS_TO_ID[conn.provider] || conn.provider);
  }
  if (connections.length > 0) {
    for (const [providerId, providerDef] of Object.entries(AI_PROVIDERS)) {
      if (providerDef?.noAuth && providerDef?.hasFree) {
        active.add(providerId);
        active.add(ALIAS_TO_ID[providerId] || providerId);
      }
    }
  }
  return active;
}

/** Attach LLM combo context/max fields only when catalog-resolved (no fabricated floor). */
export function applyComboContextFields(entry, combo) {
  if (!entry || !combo) return entry;
  const kind = combo.kind;
  if (kind === "webSearch" || kind === "webFetch") return entry;
  const comboContextWindow = resolveComboContextWindow(combo);
  if (comboContextWindow) {
    entry.context_length = comboContextWindow;
    entry.context_window = comboContextWindow;
    entry.contextWindow = comboContextWindow;
  }
  const maxOut = resolveComboMaxOutput(combo);
  if (maxOut) {
    entry.max_tokens = maxOut;
    entry.max_completion_tokens = maxOut;
  }
  // Combos always emit capabilities so the response shape is uniform (matching
  // non-combo entries). Clients rely on capabilities.tools to enable tool calling;
  // LLM combos always support it, so advertise tools:true regardless of member
  // capabilities. Preserve any pre-existing capabilities (per-combo override) via
  // spread; ignore non-object values that would degrade the spread into index keys.
  const existing = (typeof entry.capabilities === "object" && entry.capabilities !== null)
    ? entry.capabilities
    : {};
  const memberCaps = resolveComboCapabilities(combo);
  entry.capabilities = {
    ...DEFAULT_CAPABILITIES,
    ...memberCaps,
    ...(comboContextWindow ? { contextWindow: comboContextWindow } : {}),
    ...(maxOut ? { maxOutput: maxOut } : {}),
    ...existing,
    tools: (combo?.kind ?? LLM_KIND) === LLM_KIND,
  };
  return entry;
}

function modelKind(model) {
  const k = model?.kind || model?.type;
  if (!k) return LLM_KIND;
  return MODEL_TYPE_TO_KIND[k] || LLM_KIND;
}

// For dynamic/unknown model IDs (compatible providers, alias map, custom models)
// fall back to provider-level kind matching when per-model type is unavailable.
function inferKindFromUnknownModelId(modelId) {
  const lower = String(modelId).toLowerCase();
  if (/embed/.test(lower)) return "embedding";
  if (/tts|speech|audio|voice/.test(lower)) return "tts";
  if (/image|imagen|dall-?e|flux|sdxl|sd-|stable-diffusion/.test(lower)) return "image";
  return LLM_KIND;
}

async function fetchCompatibleModelIds(connection) {
  if (!connection?.apiKey) return [];

  const baseUrl = typeof connection?.providerSpecificData?.baseUrl === "string"
    ? connection.providerSpecificData.baseUrl.trim().replace(/\/$/, "")
    : "";

  if (!baseUrl) return [];

  let url = `${baseUrl}/models`;
  const headers = {
    "Content-Type": "application/json",
  };

  if (isOpenAICompatibleProvider(connection.provider)) {
    headers.Authorization = `Bearer ${connection.apiKey}`;
  } else if (isAnthropicCompatibleProvider(connection.provider)) {
    if (url.endsWith("/messages/models")) {
      url = url.slice(0, -9);
    } else if (url.endsWith("/messages")) {
      url = `${url.slice(0, -9)}/models`;
    }
    headers["x-api-key"] = connection.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    headers.Authorization = `Bearer ${connection.apiKey}`;
  } else {
    return [];
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    const response = await fetch(url, {
      method: "GET",
      headers,
      cache: "no-store",
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (!response.ok) return [];

    const data = await response.json();
    const rawModels = parseOpenAIStyleModels(data);

    return Array.from(
      new Set(
        rawModels
          .map((model) => model?.id || model?.name || model?.model)
          .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "")
      )
    );
  } catch {
    return [];
  }
}

// Provider matches kindFilter when its serviceKinds intersect the requested kinds.
// LLM is the default kind for providers missing serviceKinds.
function providerMatchesKinds(providerId, kindFilter) {
  const provider = AI_PROVIDERS[providerId];
  const kinds = Array.isArray(provider?.serviceKinds) && provider.serviceKinds.length > 0
    ? provider.serviceKinds
    : [LLM_KIND];
  return kindFilter.some((k) => kinds.includes(k));
}

// Combo matches kindFilter when its `kind` field is in the list.
// Combos with no kind are treated as LLM.
function comboMatchesKinds(combo, kindFilter) {
  const kind = combo?.kind || LLM_KIND;
  return kindFilter.includes(kind);
}

/**
 * Build OpenAI-format models list filtered by service kinds.
 * @param {string[]} kindFilter - List of service kinds to include (e.g. ["llm"], ["webSearch","webFetch"]).
 */
export async function buildModelsList(kindFilter) {
  let connections = [];
  try {
    connections = await getProviderConnections();
    connections = connections.filter(c => c.isActive !== false);
  } catch (e) {
    console.log("Could not fetch providers, returning all models");
  }

  let combos = [];
  try {
    combos = await getCombos();
  } catch (e) {
    console.log("Could not fetch combos");
  }

  let customModels = [];
  try {
    customModels = await getCustomModels();
  } catch (e) {
    console.log("Could not fetch custom models");
  }

  let modelAliases = {};
  try {
    modelAliases = await getModelAliases();
  } catch (e) {
    console.log("Could not fetch model aliases");
  }

  let disabledByAlias = {};
  try {
    disabledByAlias = await getDisabledModels();
  } catch (e) {
    console.log("Could not fetch disabled models");
  }
  const isDisabled = (alias, modelId) => Array.isArray(disabledByAlias[alias]) && disabledByAlias[alias].includes(modelId);

  const activeConnectionByProvider = new Map();
  for (const conn of connections) {
    if (!activeConnectionByProvider.has(conn.provider)) {
      activeConnectionByProvider.set(conn.provider, conn);
    }
  }

  // Zero-config noAuth providers (opencode, mimo-free) have no DB
  // connection row, so the provider loop above never sees them and their
  // models vanish from /v1/models. Inject a virtual active connection per
  // provider flagged noAuth+hasFree — same pattern as the Dashboard's
  // /api/providers injection. Iterate AI_PROVIDERS,
  // NOT the transport barrel: buildTransport copies hasFree but drops noAuth,
  // so PROVIDERS.opencode.noAuth is undefined and the injection would silently
  // miss opencode. Keyed public gateways (openrouter, nousresearch,
  // felo-web, …) must NOT appear here — their models 401 without a stored
  // key. The static branch below (connections.length === 0) reads
  // PROVIDER_MODELS directly and is untouched by this.
  for (const [providerId, providerDef] of Object.entries(AI_PROVIDERS)) {
    if (providerDef?.noAuth && providerDef?.hasFree && !activeConnectionByProvider.has(providerId)) {
      activeConnectionByProvider.set(providerId, {
        id: `${providerId}-virtual`,
        provider: providerId,
        isActive: true,
        providerSpecificData: { virtual: true },
      });
    }
  }

  const models = [];

  // Client-facing model id for Claude Code: dashify Claude family N.M → N-M.
  // ONLY for Kiro (kr/kiro) — inverse of resolveKiroModel dash→dot lives there.
  // Do NOT dashify other providers (e.g. github Copilot keeps dotted registry ids).
  const KIRO_CLIENT_DASHIFY = new Set(["kr", "kiro"]);
  const clientModelId = (providerKey, modelId) => {
    const key = String(providerKey || "");
    const resolved = ALIAS_TO_ID[key] || key;
    if (KIRO_CLIENT_DASHIFY.has(key) || KIRO_CLIENT_DASHIFY.has(resolved)) {
      return toClaudeCodeModelId(modelId);
    }
    return modelId;
  };

  // Combos first (filtered by kind). Web combos expose `kind` so AI knows search vs fetch.
  for (const combo of combos) {
    if (!comboMatchesKinds(combo, kindFilter)) continue;
    const memberIds = Array.isArray(combo?.models)
      ? combo.models.map((m) => (typeof m === "string" ? m : m?.id || "")).filter(Boolean)
      : [];
    const entry = {
      id: combo.name,
      object: "model",
      owned_by: "combo",
      isCombo: true,
      ...(memberIds.length > 0 ? {
        comboMembers: memberIds.slice(0, 8),
        comboMemberCount: memberIds.length,
      } : {}),
    };
    if (combo.kind === "webSearch" || combo.kind === "webFetch") {
      entry.kind = combo.kind;
    } else {
      // LLM combos only — catalog-resolved context/max; never fabricate 200k/128k floors
      applyComboContextFields(entry, combo);
    }
    models.push(entry);
  }

  if (connections.length === 0) {
    // DB unavailable -> return static models, filtered by per-model kind
    const aliasToProviderId = Object.fromEntries(
      Object.entries(PROVIDER_ID_TO_ALIAS).map(([id, alias]) => [alias, id])
    );
    for (const [alias, providerModels] of Object.entries(PROVIDER_MODELS)) {
      const providerId = aliasToProviderId[alias] || alias;
      if (!providerMatchesKinds(providerId, kindFilter)) continue;
      for (const model of providerModels) {
        if (!kindFilter.includes(modelKind(model))) continue;
        if (isDisabled(alias, model.id)) continue;
        models.push({
          id: `${alias}/${clientModelId(providerId, model.id)}`,
          object: "model",
          owned_by: alias,
        });
      }
    }

    for (const customModel of customModels) {
      if (!customModel?.id || (customModel.type && customModel.type !== "llm" && customModel.type !== "model")) continue;
      // Custom models without active connection are LLM-only by current schema
      if (!kindFilter.includes(LLM_KIND)) continue;
      const providerAlias = customModel.providerAlias;
      if (!providerAlias) continue;

      const modelId = String(customModel.id).trim();
      if (!modelId) continue;

      models.push({
        id: `${providerAlias}/${clientModelId(providerAlias, modelId)}`,
        object: "model",
        owned_by: providerAlias,
      });
    }
  } else {
    // Load synced dynamic capabilities ONCE for the whole request, before the
    // per-provider loop. The DB query is async and may be unavailable (no
    // adapter yet) — fail-open to an empty map so /v1/models still serves the
    // static catalogue.
    let syncedCapabilitiesById = new Map();
    try {
      syncedCapabilitiesById = await getAllModelDynamicCapabilities();
    } catch (e) {
      console.log("Could not load synced dynamic capabilities:", e?.message);
    }

    // Hydrate the in-memory scoped cache so `getCapabilitiesForModel()` (used by
    // combo resolver, kiro live caps, etc.) sees the same synced caps /v1/models
    // serves. Cache key per `syncedModelsRepo.capabilityKey()` — split on first
    // `:` to recover `providerId:baseId`. Provider scope prevents cross-provider
    // bleed when two providers share a bare id (review finding #5).
    for (const [scopedKey, caps] of syncedCapabilitiesById.entries()) {
      const colon = scopedKey.indexOf(":");
      if (colon <= 0) continue;
      const providerId = scopedKey.slice(0, colon);
      const baseId = scopedKey.slice(colon + 1);
      // registerDynamicCapabilitiesScoped returns false on rejection (invalid
      // providerId/modelId, non-object caps, or contextWindow outside the
      // sanity bound). The writer already logs once-per-key internally
      // (review round-2 #M6 dedupe), so a silent no-op here is intentional.
      registerDynamicCapabilitiesScoped(providerId, baseId, caps);
    }

    // Provider fan-out is CONCURRENT. The loop body used to `await` each
    // provider's live-catalog fetch one after another, so /v1/models latency was
    // the SUM of every upstream round-trip across ~20 active connections
    // (measured 15s+, and >60s once a provider's OAuth token exchange stalled).
    // Each provider touches only its own locals, so building a per-provider
    // array and flattening in iteration order keeps the emitted order stable
    // while making wall time the MAX over upstreams instead. Every fetch is
    // additionally capped by withLiveFetchTimeout, so one dead upstream cannot
    // set even that MAX.
    const perProviderEntries = await Promise.allSettled(
      Array.from(activeConnectionByProvider.entries()).map(([providerId, conn]) =>
        providerMatchesKinds(providerId, kindFilter)
          ? buildProviderEntries({
              providerId,
              conn,
              kindFilter,
              customModels,
              modelAliases,
              isDisabled,
              clientModelId,
              syncedCapabilitiesById,
            })
          : Promise.resolve([]),
      ),
    );
    // allSettled rather than all: a throw from one provider's builder must
    // degrade to that provider missing from the list, not reject the whole
    // endpoint into a 500 that loses every provider. (The old sequential loop
    // propagated the same throw, so this is strictly better isolation.)
    for (const settled of perProviderEntries) {
      if (settled.status === "fulfilled") models.push(...settled.value);
      else console.log("Provider model list failed:", settled.reason?.message || settled.reason);
    }
  }

  // Inject zero-config virtual combos (auto/best-coding, auto/best-free, …)
  // AFTER the if/else so both the static-fallback path (no connections) and
  // the dynamic provider path emit them. PR #315 surfaces UI side; this is
  // the OpenAI /v1/models side. Review #320: never lose virtual combos to early return.
  const shouldIncludeLlm = !kindFilter || kindFilter.includes("all") || kindFilter.includes("llm");
  if (shouldIncludeLlm) {
    try {
      await ensureOpenCodeFreeNoTrainFresh();
    } catch {}
    const activeProviders = collectActiveProviders(connections);
    let syncedModels = {};
    if (connections.length > 0) {
      try {
        const dbMod = await import("@/lib/db");
        if (typeof dbMod?.getSyncedModelsMap === "function") {
          syncedModels = (await dbMod.getSyncedModelsMap()) || {};
        }
      } catch {}
    }
    for (const tpl of AUTO_COMBO_TEMPLATES) {
      if (models.some((m) => m.id === tpl.name)) continue;
      const virtual = resolveVirtualAutoCombo(tpl.name);
      const memberIds = (virtual?.models || []).map((m) => (typeof m === "string" ? m : m?.id || "")).filter(Boolean);
      if (memberIds.length === 0) continue; // Skip ghost combos with no usable members
      const effectiveMemberIds = filterAutoComboModelsByRuntime(memberIds, {
        connections,
        syncedModels,
        activeProviders,
        skipSyncedModelsCheck: Boolean(virtual?.liveCatalog),
      });
      const entry = {
        id: tpl.name,
        object: "model",
        owned_by: "auto-combo",
        isCombo: true,
        comboCategory: tpl.categories?.[0] || null,
        comboTier: tpl.tiers?.[0] || null,
        comboStrategy: tpl.strategy || null,
        comboMembers: effectiveMemberIds.slice(0, 8),
        comboMemberCount: effectiveMemberIds.length,
      };
      applyComboContextFields(entry, { models: effectiveMemberIds });
      models.push(entry);
    }
  }

  const dedupedModels = [];
  const seenModelIds = new Set();
  for (const model of models) {
    if (!model?.id || seenModelIds.has(model.id)) continue;
    seenModelIds.add(model.id);
    dedupedModels.push(model);
  }

  return dedupedModels;
}

/**
 * Build the /v1/models entries for one provider connection.
 *
 * Extracted from what used to be an inline loop body so the caller can run it
 * concurrently (see the Promise.all in buildModelsList). Everything it reads
 * from the caller is passed in and everything it produces is returned, so it
 * holds no cross-provider state.
 */
async function buildProviderEntries({
  providerId,
  conn,
  kindFilter,
  customModels,
  modelAliases,
  isDisabled,
  clientModelId,
  syncedCapabilitiesById,
}) {
  const out = [];
  const staticAlias = PROVIDER_ID_TO_ALIAS[providerId] || providerId;
  const outputAlias = (
    conn?.providerSpecificData?.prefix
    || getProviderAlias(providerId)
    || staticAlias
  ).trim();
      const providerModels = PROVIDER_MODELS[staticAlias] || [];
      const enabledModels = conn?.providerSpecificData?.enabledModels;
      const hasExplicitEnabledModels =
        Array.isArray(enabledModels) && enabledModels.length > 0;
      const isCompatibleProvider =
        isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId);

      // Build kind lookup for static models so we can filter even when only IDs are exposed
      const staticModelKindById = new Map(
        providerModels.map((m) => [m.id, modelKind(m)])
      );
      let liveModelKindById = new Map();
      let liveCapabilitiesById = new Map();

      let rawModelIds = hasExplicitEnabledModels
        ? Array.from(
            new Set(
              enabledModels.filter(
                (modelId) => typeof modelId === "string" && modelId.trim() !== "",
              ),
            ),
          )
        : providerModels.map((model) => model.id);

      if (isCompatibleProvider && rawModelIds.length === 0 && !UPSTREAM_CONNECTION_RE.test(providerId)) {
        rawModelIds = await fetchCompatibleModelIds(conn);
      }

      const stripKnownPrefix = (modelId) => {
        if (typeof modelId !== "string") return "";
        if (staticModelKindById.has(modelId)) return modelId;
        if (modelId.startsWith(`${outputAlias}/`)) {
          return modelId.slice(outputAlias.length + 1);
        }
        if (modelId.startsWith(`${staticAlias}/`)) {
          return modelId.slice(staticAlias.length + 1);
        }
        return modelId;
      };

      const recordLiveMetadata = (list) => {
        rawModelIds = list.map((m) => m.id);
        liveModelKindById = new Map();
        liveCapabilitiesById = new Map();
        for (const m of list) {
          if (typeof m?.id !== "string" || !m.id.trim()) continue;
          const kind = modelKind(m);
          liveModelKindById.set(m.id, kind);
          if (m.capabilities) {
            liveCapabilitiesById.set(m.id, m.capabilities);
          }
        }
      };

      // Config-driven live catalog override (e.g. Kiro returns dynamic
      // -thinking/-agentic variants per account). On failure or timeout, fall
      // back to whatever rawModelIds already holds.
      const liveResolver = LIVE_MODEL_RESOLVERS[providerId];
      if (liveResolver && !hasExplicitEnabledModels) {
        try {
          const live = await withLiveFetchTimeout(liveResolver(conn), providerId);
          if (live?.models?.length) {
            recordLiveMetadata(live.models);
          }
        } catch (err) {
          console.log(`Live model fetch failed for ${providerId}: ${err?.message || err}`);
        }
      }

      // Generic OpenAI-compatible fallback: every provider whose registry
      // entry has `modelsFetcher.type === "openai"` (bai, venice, gmi, vercel,
      // perplexity, nousresearch, tokenrouter). Provides live catalog to
      // /v1/models and the Add Model to Combo dropdown for newly-released
      // models that aren't in the static `models: []` seed.
      if (!liveResolver && !hasExplicitEnabledModels && rawModelIds.length === 0) {
        try {
          const generic = await withLiveFetchTimeout(
            LIVE_MODEL_RESOLVERS["__openai-generic__"](conn, providerId),
            `${providerId} (openai-generic)`,
          );
          if (generic?.models?.length) {
            recordLiveMetadata(generic.models);
          }
        } catch (err) {
          console.log(`Generic openai fetch failed for ${providerId}: ${err?.message || err}`);
        }
      }

      const modelIds = (hasExplicitEnabledModels ? rawModelIds.map(stripKnownPrefix) : rawModelIds)
        .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "")
        .filter((modelId) => providerId !== "antigravity" || !isAntigravityHiddenModel(modelId));

      const customModelKindById = new Map();
      const customModelIds = customModels
        .filter((m) => {
          if (!m?.id) return false;
          const kind = getModelKind(m) || LLM_KIND;
          // imageToText custom models are vision-capable chat models: expose them
          // both in the default LLM list and in /v1/models/image-to-text.
          if (!kindFilter.includes(kind) && !(kind === "imageToText" && kindFilter.includes(LLM_KIND))) return false;
          const alias = m.providerAlias;
          return alias === staticAlias || alias === outputAlias || alias === providerId;
        })
        .map((m) => {
          const modelId = String(m.id).trim();
          if (modelId) customModelKindById.set(modelId, getModelKind(m) || LLM_KIND);
          return modelId;
        })
        .filter((modelId) => modelId !== "");

      const aliasModelIds = Object.values(modelAliases || {})
        .filter((fullModel) => {
          if (typeof fullModel !== "string" || !fullModel.includes("/")) return false;
          return (
            fullModel.startsWith(`${outputAlias}/`) ||
            fullModel.startsWith(`${staticAlias}/`) ||
            fullModel.startsWith(`${providerId}/`)
          );
        })
        .map((fullModel) => {
          if (fullModel.startsWith(`${outputAlias}/`)) {
            return fullModel.slice(outputAlias.length + 1);
          }
          if (fullModel.startsWith(`${staticAlias}/`)) {
            return fullModel.slice(staticAlias.length + 1);
          }
          if (fullModel.startsWith(`${providerId}/`)) {
            return fullModel.slice(providerId.length + 1);
          }
          return fullModel;
        })
        .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "")
        .filter((modelId) => providerId !== "antigravity" || !isAntigravityHiddenModel(modelId));

      const mergedModelIds = Array.from(new Set([...modelIds, ...customModelIds, ...aliasModelIds]));

      for (const modelId of mergedModelIds) {
        // Resolve kind: prefer custom/live metadata, then static, then ID heuristics.
        const customKind = customModelKindById.get(modelId);
        const liveKind = liveModelKindById.get(modelId);
        const kind = customKind || liveKind || staticModelKindById.get(modelId) || inferKindFromUnknownModelId(modelId);
        // imageToText custom models stay in the LLM list (vision-capable chat models)
        const allowAsLlm = kind === "imageToText" && kindFilter.includes(LLM_KIND);
        if (!kindFilter.includes(kind) && !allowAsLlm) continue;
        if (isDisabled(outputAlias, modelId) || isDisabled(staticAlias, modelId)) continue;

        const model = {
          // Scope dashify by providerId (not outputAlias) so custom prefixes on Kiro still convert.
          id: `${outputAlias}/${clientModelId(providerId, modelId)}`,
          object: "model",
          owned_by: outputAlias,
        };
        const staticCaps = capabilitiesFromServiceKind(customKind || liveKind)
          || getCapabilitiesForModel(providerId, modelId)
          || DEFAULT_CAPABILITIES;
        // Synced caps are keyed `providerId:baseId` (save/getAll scope them), so
        // look up the scoped form first, then the legacy bare form for
        // pre-scoped rows. Validity (a positive finite context window) is
        // enforced by the repo reader.
        const bareId = modelId.split("/").pop();
        const baseWithoutReview = bareId.endsWith("-review") ? bareId.slice(0, -7) : null;
        const syncedCaps = syncedCapabilitiesById.get(`${providerId}:${bareId}`)
          || (baseWithoutReview ? syncedCapabilitiesById.get(`${providerId}:${baseWithoutReview}`) : null)
          || syncedCapabilitiesById.get(`${providerId}:${modelId}`)
          || syncedCapabilitiesById.get(bareId)
          || (baseWithoutReview ? syncedCapabilitiesById.get(baseWithoutReview) : null)
          || syncedCapabilitiesById.get(modelId);
        const liveCaps = liveCapabilitiesById.get(modelId) || null;
        const caps = {
          ...staticCaps,
          ...(syncedCaps || {}),
          ...(liveCaps || {}),
        };
        if (kind === LLM_KIND || allowAsLlm) {
          // Resolve the real limits from a source that actually knows this model.
          // `getCapabilitiesForModel` merges DEFAULT_CAPABILITIES (contextWindow
          // 200000, maxOutput 64000) unconditionally, so for a model absent from
          // the PROVIDER / MODEL / PATTERN tables it hands back that floor as if
          // it were fact — clients then size their budget to a number that is
          // both unverifiable and, in both directions, harmful (over-long prompts
          // fail with context_overflow; under-long ones waste the real window).
          // `resolveKnownLimits` (the strict resolver) returns
          // undefined for a genuinely unknown model, which is what lets us omit
          // the field instead of inventing it. Same contract the combo path
          // already uses in applyComboContextFields.
          //
          // Precedence matches the caps spread above: live > synced > catalogue.
          // One catalogue walk, not two — resolveKnownLimits resolves context
          // and output together (and is memoized), where calling the two
          // single-field resolvers walked PATTERN_CAPABILITIES twice per model.
          const known = resolveKnownLimits(providerId, modelId);
          const contextWindow = firstKnownNumber(
            liveCaps?.contextWindow,
            syncedCaps?.contextWindow,
            known.contextWindow,
          );
          const maxOutput = firstKnownNumber(
            liveCaps?.maxOutput,
            syncedCaps?.maxOutput,
            known.maxOutput,
          );
          if (contextWindow) {
            model.context_length = contextWindow;
            model.context_window = contextWindow;
            model.contextWindow = contextWindow;
          }
          if (maxOutput) {
            model.max_tokens = maxOutput;
            model.max_completion_tokens = maxOutput;
          }
          // Keep `capabilities` consistent with the top-level fields: drop the
          // default floor when no source knew a real value, rather than
          // publishing capabilities.contextWindow: 200000 next to an absent
          // context_length.
          if (!contextWindow) delete caps.contextWindow;
          if (!maxOutput) delete caps.maxOutput;
        }
        model.capabilities = caps;
        out.push(model);
      }

      // Web search/fetch — provider IS the model, expose as {alias}/search and/or {alias}/fetch with explicit kind
      const providerInfo = AI_PROVIDERS[providerId];
      if (kindFilter.includes("webSearch") && providerInfo?.searchConfig) {
        out.push({
          id: `${outputAlias}/search`,
          object: "model",
          kind: "webSearch",
          owned_by: outputAlias,
        });
      }
      if (kindFilter.includes("webFetch") && providerInfo?.fetchConfig) {
        out.push({
          id: `${outputAlias}/fetch`,
          object: "model",
          kind: "webFetch",
          owned_by: outputAlias,
        });
      }

  return out;
}


/**
 * Handle CORS preflight
 */
export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

/**
 * GET /v1/models - OpenAI compatible models list (LLM/chat models only by default).
 * For other capabilities use /v1/models/{kind} (image, tts, stt, embedding, image-to-text, web).
 */
export async function GET() {
  try {
    const data = await buildModelsList([LLM_KIND]);
    return Response.json({ object: "list", data }, {
      headers: { "Access-Control-Allow-Origin": "*" },
    });
  } catch (error) {
    console.log("Error fetching models:", error);
    return Response.json(
      { error: { message: error.message, type: "server_error" } },
      { status: 500 }
    );
  }
}
