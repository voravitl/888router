import { NextResponse } from "next/server";
import { ANTIGRAVITY_IDE_USER_AGENT, ANTIGRAVITY_IDE_VERSION } from "open-sse/providers/shared.js";
import { parseCloudflareModelsResponse } from "@/lib/cloudflareAiModels";
import { getProviderConnectionById } from "@/models";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider, isPublicModelsProvider, getProviderAlias, ALIAS_TO_ID } from "@/shared/constants/providers.js";
import { KiroService } from "@/lib/oauth/services/kiro";
import { OllamaService } from "@/lib/oauth/services/ollama";
import { GEMINI_CONFIG, ANTIGRAVITY_CONFIG } from "@/lib/oauth/constants/oauth";
import { refreshGoogleToken, updateProviderCredentials, refreshKiroToken } from "@/sse/services/tokenRefresh";
import { resolveOllamaLocalHost, PROVIDERS } from "open-sse/config/providers.js";
import { parseAntigravityLiveModels } from "open-sse/providers/models/helpers.js";
import { refreshProviderCredentials } from "open-sse/services/oauthCredentialManager.js";
import { resolveQoderModels } from "open-sse/services/qoderModels.js";
import { formatModelsFetchError, safeLogDetail } from "@/lib/upstreamErrorDetail";
import { resolveCodexDiscoveryVersion } from "open-sse/services/codexDiscoveryVersion.js";
import { normalizeUpstreamModel, collectNormalizedCapabilities } from "open-sse/services/upstreamModelNormalizer.js";

const GEMINI_CLI_MODELS_URL = "https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels";

const parseOpenAIStyleModels = (data) => {
  if (Array.isArray(data)) return data;
  return data?.data || data?.models || data?.results || [];
};

const expandGeminiTieredModel = (id, displayName) => {
  const match = typeof id === "string" ? id.match(/^(gemini-[\d.]+-flash)-tiered$/) : null;
  if (match) {
    const prefix = match[1];
    const ver = prefix.replace("gemini-", "").replace("-flash", "");
    return [
      { id, name: displayName || id },
      { id: `${prefix}-high`, name: `Gemini ${ver} Flash (High)` },
      { id: `${prefix}-medium`, name: `Gemini ${ver} Flash (Medium)` },
      { id: `${prefix}-low`, name: `Gemini ${ver} Flash (Low)` },
    ];
  }
  return [{ id, name: displayName || id }];
};

const parseGeminiCliModels = (data) => {
  if (Array.isArray(data?.models)) {
    return data.models
      .flatMap((item) => {
        const id = item?.id || item?.model || item?.name;
        if (!id) return [];
        return expandGeminiTieredModel(id, item?.displayName || item?.name || id);
      })
      .filter(Boolean);
  }

  if (data?.models && typeof data.models === "object") {
    return Object.entries(data.models)
      .filter(([, info]) => !info?.isInternal)
      .flatMap(([id, info]) => {
        return expandGeminiTieredModel(id, info?.displayName || info?.name || id);
      });
  }

  return [];
};

const appendCodexReviewModels = (models) => models.flatMap((model) => {
  const id = model?.id || model?.slug || model?.model || model?.name;
  if (!id) return [];
  const name = model?.display_name || model?.displayName || model?.name || id;
  const contextLength = Number(model?.max_context_window || model?.context_window || model?.context_length || model?.contextWindow) || undefined;
  const vision = Array.isArray(model?.input_modalities)
    ? model.input_modalities.includes("image")
    : (model?.vision ?? model?.supportsImages ?? model?.supportsVision);
  const normalized = {
    ...model,
    id,
    name,
    ...(contextLength ? { context_length: contextLength, contextWindow: contextLength } : {}),
    ...(vision !== undefined ? { vision: Boolean(vision) } : {}),
  };
  const isChatModel = (model?.type || "llm") !== "image" && !id.toLowerCase().includes("embed");
  if (!isChatModel || id.endsWith("-review")) return [normalized];
  return [
    normalized,
    {
      ...normalized,
      id: `${id}-review`,
      name: `${name} Review`,
      upstreamModelId: id,
      quotaFamily: "review",
    },
  ];
});

const parseCodexModels = (data) => appendCodexReviewModels(parseOpenAIStyleModels(data));

// Every spelling a stored model string may use for this provider: the canonical
// id plus the primary alias and any extra aliases (opencode → oc/zen/…), so a
// prune matches whichever form the row was saved with.
function providerAliasSpellings(providerId) {
  const spellings = new Set([providerId]);
  const primary = getProviderAlias(providerId);
  if (primary) spellings.add(primary);
  for (const [candidate, id] of Object.entries(ALIAS_TO_ID)) {
    if (id === providerId) spellings.add(candidate);
  }
  return [...spellings];
}

// Enrich models with lastSyncedAt / firstSeenAt from the syncedModels kv.
// Only stamps when models.length > 0 (empty list is a static-fallback signal).
export async function buildModelsResponse({ provider, connectionId, models, warning, reconcile = true, comboIssues }) {
  // Fold every upstream spelling (modalities.input, limit, input_modalities,
  // supportsImages, ...) into one canonical shape. Done here for ALL providers
  // so every sync path stores and returns the same capability fields.
  const rawModels = (Array.isArray(models) ? models.filter((m) => m && m.id) : [])
    .map((m) => normalizeUpstreamModel(provider, m));
  // Dedup by model ID (upstream may return duplicates)
  const seen = new Set();
  const safeModels = [];
  for (const m of rawModels) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    safeModels.push(m);
  }
  let stampMap = {};
  const shouldReconcile = reconcile !== false;
  if (safeModels.length > 0) {
    try {
      const db = await import("@/lib/db");
      if (shouldReconcile && typeof db.stampSyncedModels === "function") {
        await db.stampSyncedModels(safeModels.map((m) => ({ connectionId, modelId: m.id })));
      }
      if (typeof db.getSyncedModelsMap === "function") {
        stampMap = (await db.getSyncedModelsMap()) || {};
      }

      // A NON-EMPTY model list means the live upstream answered. Mark this
      // connection's previously-synced-but-now-absent ids as `stale` ghosts
      // instead of deleting them (combos/aliases may still reference them).
      // Never run on an empty list or static-fallback response — that must
      // not stamp, reconcile, or overwrite synced capabilities.
      if (shouldReconcile) {
        let staleKeys = {};
        try {
          const repo = await import("@/lib/db/repos/syncedModelsRepo.js");
          if (typeof repo.reconcileSyncedModelsForConnection === "function") {
            staleKeys = (await repo.reconcileSyncedModelsForConnection(connectionId, safeModels.map((m) => m.id))) || {};
          }
        } catch (reconcileErr) {
          console.log("Failed to reconcile synced models:", reconcileErr?.message);
        }

        // ...and then remove the rows that still advertise those transitions.
        // The input is ONLY the ids that reconcile just marked stale — i.e.
        // ids this connection previously served and upstream stopped listing.
        // Comparing against the whole live list instead is unsafe: catalogues
        // spell ids differently from the stored form (ollama answers
        // `glm-5.3:cloud` for `ollama/glm-5.3`) and that comparison deleted 492
        // healthy aliases in v0.15.280.
        try {
          const staleIds = Object.keys(staleKeys).map((key) => key.slice(key.indexOf(":") + 1));
          if (staleIds.length > 0) {
            const pruneRepo = await import("@/lib/db/repos/pruneRetiredModelsRepo.js");
            if (typeof pruneRepo.pruneRetiredModels === "function") {
              const pruned = await pruneRepo.pruneRetiredModels({
                providerAliases: providerAliasSpellings(provider),
                retiredModelIds: staleIds,
                connectionId,
              });
              const dropped = [
                ...pruned.aliases,
                ...pruned.customModels,
                ...pruned.combos,
                ...pruned.syncedModels,
              ];
              if (dropped.length > 0) {
                console.log(
                  `Pruned ${dropped.length} retired reference(s) for ${provider}:`,
                  dropped.join(", ")
                );
              }
            }
          }
        } catch (pruneErr) {
          console.log("Failed to prune retired models:", pruneErr?.message);
        }

        // Extract & persist the full normalized capability set from the upstream
        // response. Provider-scoped only: the bare-modelId in-memory register
        // bled caps across providers sharing an id (PR #292 lesson).
        try {
          if (typeof db.saveModelDynamicCapabilities === "function") {
            for (const m of safeModels) {
              const caps = collectNormalizedCapabilities(m);
              if (Object.keys(caps).length === 0) continue;
              await db.saveModelDynamicCapabilities(provider, m.id, caps);
            }
          }
        } catch (capErr) {
          console.log("Failed to save dynamic capabilities:", capErr?.message);
        }
      }
    } catch (error) {
      console.log("Failed to stamp synced models:", error?.message);
      stampMap = {};
    }
  }
  const enrichedModels = safeModels.map((m) => {
    const entry = stampMap[`${connectionId}:${m.id}`];
    return {
      ...m,
      lastSyncedAt: entry?.lastSyncedAt ?? null,
      firstSeenAt: entry?.firstSeenAt ?? null,
      status: entry?.status || "active",
      missingSince: entry?.missingSince ?? null,
      ...collectNormalizedCapabilities(m),
      source: shouldReconcile ? "synced" : (entry ? "synced" : (m.source || "static")),
    };
  });
  const payload = {
    provider,
    connectionId,
    models: enrichedModels,
  };
  if (warning !== undefined) payload.warning = warning;
  if (comboIssues !== undefined) payload.comboIssues = comboIssues;
  return NextResponse.json(payload);
}

// Zen and Go are the two OpenCode catalogues; each is the other's fallback
// spelling (`hy4-flash-free` ⇄ `hy4-flash`). Map a synced provider onto the
// catalogue that can offer a replacement.
const OTHER_OPENCODE_CATALOG = {
  opencode: { providers: ["opencode-go"], prefix: "ocg" },
  "opencode-zen": { providers: ["opencode-go"], prefix: "ocg" },
  "opencode-go": { providers: ["opencode", "opencode-zen"], prefix: "oc" },
};

// Read the opposite catalogue's last-synced ids. Read-only: a stale ghost is
// not "served" and must not become a suggestion.
async function otherOpencodeCatalogIds(provider) {
  const other = OTHER_OPENCODE_CATALOG[provider];
  if (!other) return {};
  try {
    const { getProviderConnections } = await import("@/lib/localDb");
    const { getSyncedModelsMap } = await import("@/lib/db");
    const connections = (await getProviderConnections()) || [];
    const ids = new Set();
    const synced = (await getSyncedModelsMap()) || {};
    for (const conn of connections) {
      if (!other.providers.includes(conn?.provider)) continue;
      const prefix = `${conn.id}:`;
      for (const [key, entry] of Object.entries(synced)) {
        if (!key.startsWith(prefix) || entry?.status === "stale") continue;
        ids.add(key.slice(prefix.length));
      }
    }
    if (ids.size === 0) return {};
    return { [other.prefix]: [...ids] };
  } catch (error) {
    console.log("Failed to read the other OpenCode catalogue:", error?.message);
    return {};
  }
}

// Only a non-empty live list is evidence the catalogue answered; an empty one
// must not raise alarms from combos the static seed cannot confirm. `liveIds`
// must be the RAW upstream ids: the Zen branch filters the listing down to
// free models for the dashboard, but a combo may legitimately reference a paid
// id the upstream still serves.
async function findComboIssuesForProvider(provider, liveIds) {
  if (provider !== "opencode" && provider !== "opencode-go") return undefined;
  const ids = (liveIds || []).filter(Boolean);
  if (ids.length === 0) return undefined;
  try {
    const [{ findComboIssues }, otherCatalogIds] = await Promise.all([
      import("@/lib/db/repos/comboIssuesRepo.js"),
      otherOpencodeCatalogIds(provider),
    ]);
    return await findComboIssues({
      provider,
      providerAliases: providerAliasSpellings(provider),
      liveIds: ids,
      otherCatalogIds,
    });
  } catch (error) {
    console.log("Failed to compute combo issues:", error?.message);
    return undefined;
  }
}

const createOpenAIModelsConfig = (url) => ({
  url,
  method: "GET",
  headers: { "Content-Type": "application/json" },
  authHeader: "Authorization",
  authPrefix: "Bearer ",
  parseResponse: parseOpenAIStyleModels
});

const resolveQwenModelsUrl = (connection) => {
  const fallback = "https://portal.qwen.ai/v1/models";
  const raw = connection?.providerSpecificData?.resourceUrl;
  if (!raw || typeof raw !== "string") return fallback;
  const value = raw.trim();
  if (!value) return fallback;
  if (value.startsWith("http://") || value.startsWith("https://")) {
    return `${value.replace(/\/$/, "")}/models`;
  }
  return `https://${value.replace(/\/$/, "")}/v1/models`;
};

// Provider models endpoints configuration
const PROVIDER_MODELS_CONFIG = {
  claude: {
    url: "https://api.anthropic.com/v1/models",
    method: "GET",
    headers: {
      "Anthropic-Version": "2023-06-01",
      "Anthropic-Beta": "oauth-2025-04-20",
      "Content-Type": "application/json"
    },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || []
  },
  gemini: {
    url: "https://generativelanguage.googleapis.com/v1beta/models",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authQuery: "key", // Use query param for API key
    parseResponse: (data) => data.models || []
  },
  qwen: {
    url: "https://portal.qwen.ai/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || []
  },
  codex: {
    url: "https://chatgpt.com/backend-api/codex/models",
    method: "GET",
    headers: { "Content-Type": "application/json", "Accept": "application/json", "originator": "codex_cli_rs" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: parseCodexModels
  },
  antigravity: {
    // Google CloudCode has no `:models` endpoint (404). The real endpoint is
    // `:fetchAvailableModels` — same as gemini-cli (GEMINI_CLI_MODELS_URL) — with
    // the shared parseAntigravityLiveModels parser. antigravity is deprecated with a
    // static registry fallback, so a failed dynamic fetch degrades quietly.
    url: GEMINI_CLI_MODELS_URL,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    body: {},
    parseResponse: (data) => parseAntigravityLiveModels(data, PROVIDERS.antigravity?.models)
  },
  github: {
    url: "https://api.githubcopilot.com/models",
    method: "GET",
    headers: {
      "Content-Type": "application/json",
      "Copilot-Integration-Id": "vscode-chat",
      "editor-version": "vscode/1.107.1",
      "editor-plugin-version": "copilot-chat/0.26.7",
      "user-agent": "GitHubCopilotChat/0.26.7"
    },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => {
      if (!data?.data) return [];
      // Filter out embeddings, non-chat models, and disabled models
      return data.data
        .filter(m => m.capabilities?.type === "chat")
        .filter(m => m.policy?.state !== "disabled") // Only return explicitly enabled models
        .map(m => ({
          id: m.id,
          name: m.name || m.id,
          version: m.version,
          capabilities: m.capabilities,
          isDefault: m.model_picker_enabled === true
        }));
    }
  },
  openai: createOpenAIModelsConfig("https://api.openai.com/v1/models"),
  openrouter: createOpenAIModelsConfig("https://openrouter.ai/api/v1/models"),
  anthropic: {
    url: "https://api.anthropic.com/v1/models",
    method: "GET",
    headers: {
      "Anthropic-Version": "2023-06-01",
      "Content-Type": "application/json"
    },
    authHeader: "x-api-key",
    parseResponse: (data) => data.data || []
  },
  agentrouter: {
    url: "https://agentrouter.org/v1/models",
    method: "GET",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "Claude-Code/0.2.29",
      "anthropic-version": "2023-06-01",
    },
    authHeader: "x-api-key",
    parseResponse: (data) => (Array.isArray(data) ? data : data?.data || data?.models || []),
  },

  alicode: {
    url: "https://coding.dashscope.aliyuncs.com/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || []
  },
  "alicode-intl": {
    url: "https://coding-intl.dashscope.aliyuncs.com/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || []
  },
  "volcengine-ark": createOpenAIModelsConfig("https://ark.cn-beijing.volces.com/api/coding/v3/models"),
  byteplus: createOpenAIModelsConfig("https://ark.ap-southeast.bytepluses.com/api/coding/v3/models"),

  // OpenAI-compatible API key providers
  deepseek: createOpenAIModelsConfig("https://api.deepseek.com/models"),
  groq: createOpenAIModelsConfig("https://api.groq.com/openai/v1/models"),
  xai: createOpenAIModelsConfig("https://api.x.ai/v1/models"),
  mistral: createOpenAIModelsConfig("https://api.mistral.ai/v1/models"),
  perplexity: createOpenAIModelsConfig("https://api.perplexity.ai/models"),
  together: createOpenAIModelsConfig("https://api.together.xyz/v1/models"),
  fireworks: createOpenAIModelsConfig("https://api.fireworks.ai/inference/v1/models"),
  cerebras: createOpenAIModelsConfig("https://api.cerebras.ai/v1/models"),
  cohere: createOpenAIModelsConfig("https://api.cohere.ai/v1/models"),
  nebius: createOpenAIModelsConfig("https://api.studio.nebius.ai/v1/models"),
  siliconflow: createOpenAIModelsConfig("https://api.siliconflow.cn/v1/models"),
  hyperbolic: createOpenAIModelsConfig("https://api.hyperbolic.xyz/v1/models"),
  ollama: createOpenAIModelsConfig("https://ollama.com/api/tags"),
  // ollama-local: url resolved dynamically below via providerSpecificData.baseUrl
  nanobanana: createOpenAIModelsConfig("https://api.nanobananaapi.ai/v1/models"),
  chutes: createOpenAIModelsConfig("https://llm.chutes.ai/v1/models"),
  nvidia: createOpenAIModelsConfig("https://integrate.api.nvidia.com/v1/models"),
  assemblyai: createOpenAIModelsConfig("https://api.assemblyai.com/v1/models"),

  // API-key providers with OpenAI-style GET /models endpoints
  blackbox: createOpenAIModelsConfig("https://api.blackbox.ai/v1/models"),
  kimi: createOpenAIModelsConfig("https://api.kimi.com/coding/v1/models"),
  minimax: createOpenAIModelsConfig("https://api.minimax.io/v1/models"),
  "minimax-cn": createOpenAIModelsConfig("https://api.minimaxi.com/v1/models"),
  opencode: createOpenAIModelsConfig("https://opencode.ai/zen/v1/models"),
  "opencode-zen": createOpenAIModelsConfig("https://opencode.ai/zen/v1/models"),
  "opencode-go": createOpenAIModelsConfig("https://opencode.ai/zen/go/v1/models"),
  venice: createOpenAIModelsConfig("https://api.venice.ai/api/v1/models"),
  "vercel-ai-gateway": createOpenAIModelsConfig("https://ai-gateway.vercel.sh/v1/models"),
  tokenrouter: createOpenAIModelsConfig("https://api.tokenrouter.com/v1/models"),
  "xiaomi-mimo": createOpenAIModelsConfig("https://api.xiaomimimo.com/v1/models"),
  // GLM coding API: non-standard /v4 path, verified live to return the OpenAI {object,data} shape
  glm: createOpenAIModelsConfig("https://api.z.ai/api/coding/paas/v4/models"),
  nousresearch: createOpenAIModelsConfig("https://inference-api.nousresearch.com/v1/models"),
  "nous-portal": createOpenAIModelsConfig("https://inference-api.nousresearch.com/v1/models"),
  bai: createOpenAIModelsConfig("https://api.b.ai/v1/models"),
  "b-ai": createOpenAIModelsConfig("https://api.b.ai/v1/models"),
  gmi: createOpenAIModelsConfig("https://api.gmi-serving.com/v1/models"),
  "gmi-cloud": createOpenAIModelsConfig("https://api.gmi-serving.com/v1/models"),
  gmicloud: createOpenAIModelsConfig("https://api.gmi-serving.com/v1/models"),

  // Cloudflare Workers AI: account-scoped endpoint, requires accountId in path.
  // URL resolved per-request in buildFetchRequest (below) from providerSpecificData.accountId.
  // Response shape: { result: [{ id, name, description, source, task: { ... } }] }.
  "cloudflare-ai": {
    url: "https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/models/search",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: parseCloudflareModelsResponse,
  },
};

/**
 * GET /api/providers/[id]/models - Get models list from provider
 */
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    let connection = await getProviderConnectionById(id);

    if (!connection) {
      try {
        const { getProviderConnections } = await import("@/models");
        const matching = await getProviderConnections({ provider: id, isActive: true });
        if (matching?.length > 0) {
          connection = matching[0];
        }
      } catch {}
    }

    if (!connection) {
      if (isPublicModelsProvider(id)) {
        connection = { id: `public:${id}`, provider: id, isActive: true };
      } else {
        return NextResponse.json({ error: "Connection not found" }, { status: 404 });
      }
    }

    if (isOpenAICompatibleProvider(connection.provider)) {
      const baseUrl = connection.providerSpecificData?.baseUrl;
      if (!baseUrl) {
        return NextResponse.json({ error: "No base URL configured for OpenAI compatible provider" }, { status: 400 });
      }
      const url = `${baseUrl.replace(/\/$/, "")}/models`;
      const response = await fetch(url, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${connection.apiKey}`,
        },
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.log(`Error fetching models from ${connection.provider}:`, safeLogDetail(response.status, errorText));
        return NextResponse.json(
          { error: formatModelsFetchError(response.status, errorText) },
          { status: response.status }
        );
      }

      const data = await response.json();
      const models = data.data || data.models || [];

      return buildModelsResponse({
        provider: connection.provider,
        connectionId: connection.id,
        models
      });
    }

    if (isAnthropicCompatibleProvider(connection.provider)) {
      let baseUrl = connection.providerSpecificData?.baseUrl;
      if (!baseUrl) {
        return NextResponse.json({ error: "No base URL configured for Anthropic compatible provider" }, { status: 400 });
      }

      baseUrl = baseUrl.replace(/\/$/, "");
      if (baseUrl.endsWith("/messages")) {
        baseUrl = baseUrl.slice(0, -9);
      }

      const url = `${baseUrl}/models`;
      const response = await fetch(url, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": connection.apiKey,
          "anthropic-version": "2023-06-01",
          "Authorization": `Bearer ${connection.apiKey}`
        },
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.log(`Error fetching models from ${connection.provider}:`, safeLogDetail(response.status, errorText));
        return NextResponse.json(
          { error: formatModelsFetchError(response.status, errorText) },
          { status: response.status }
        );
      }

      const data = await response.json();
      const models = data.data || data.models || [];

      return buildModelsResponse({
        provider: connection.provider,
        connectionId: connection.id,
        models
      });
    }

    // Kiro: Try dynamic model fetching first
    if (connection.provider === "kiro") {
      let warning;
      try {
        const kiroService = new KiroService();
        const storedProfileArn = connection.providerSpecificData?.profileArn;
        // Only send a profileArn we actually have on the connection. ListAvailableModels
        // strictly enforces profileArn ownership: the hardcoded shared default ARN
        // (resolveDefaultProfileArn) returns AccessDeniedException (403) for Builder-ID/
        // social tokens whose bound profile differs (verified live), while omitting
        // profileArn makes AWS fall back to the token's own bound profile (200 OK).
        // NOTE: diverges from the chat translators (claude/openai-to-kiro.js) and usage
        // lookup (usage/kiro.js) which still inject the shared default — GenerateAssistant
        // Response tolerates it today, ListAvailableModels does not; those need separate
        // live verification.
        const profileArn = storedProfileArn || "";
        const accessToken = connection.accessToken;
        const refreshToken = connection.refreshToken;

        if (accessToken) {
          try {
            const models = await kiroService.listAvailableModels(accessToken, profileArn);
            return buildModelsResponse({
              provider: connection.provider,
              connectionId: connection.id,
              models
            });
          } catch (error) {
            if (error.message.includes("AccessDeniedException") && refreshToken) {
              console.log("Kiro token invalid/expired. Attempting refresh...");
              const refreshed = await refreshKiroToken(refreshToken, connection.providerSpecificData);

              if (refreshed?.accessToken) {
                await updateProviderCredentials(connection.id, {
                  accessToken: refreshed.accessToken,
                  refreshToken: refreshed.refreshToken || refreshToken,
                  expiresIn: refreshed.expiresIn,
                });

                const refreshedProfileArn = refreshed.profileArn || profileArn;
                const models = await kiroService.listAvailableModels(refreshed.accessToken, refreshedProfileArn);
                return buildModelsResponse({
                  provider: connection.provider,
                  connectionId: connection.id,
                  models
                });
              }
            }
            throw error; // Let outer catch handle it
          }
        }
      } catch (error) {
        // Dynamic listing failed — surface the actual error and let the client keep using
        // the built-in static catalog. (The common historical cause, a 403 "subscription
        // does not support this application", was a missing kiro-ide User-Agent header,
        // now fixed in listAvailableModels — so this path is a genuine-failure fallback.)
        const message = error?.message || "";
        warning = `Failed to fetch Kiro models: ${message}`;
        console.log("Failed to fetch Kiro models dynamically, falling back to static:", message);
      }

      // Return an empty dynamic list so the client keeps using the built-in static
      // catalog. Do NOT inject the static catalog here: this endpoint is shared with
      // basic-chat, which would then show every Kiro model twice (static prefixed id
      // + unprefixed live id that dedupe cannot collapse).
      return buildModelsResponse({
        provider: connection.provider,
        connectionId: connection.id,
        models: [],
        warning,
      });
    }

    // Qoder: fetch the live COSY-signed catalog — the same source chat uses
    // for per-model model_config (open-sse/services/qoderModels.js).
    if (connection.provider === "qoder") {
      let warning;
      try {
        const catalog = await resolveQoderModels(connection, { forceRefresh: true });
        if (catalog) {
          if (catalog.models.length === 0) {
            // Valid token but upstream published every model as enable:false —
            // seen live on 0-credit / quota-exceeded accounts. Surface it
            // instead of silently returning an empty table.
            warning = "Qoder catalog fetched, but every model is disabled for this account (check plan/credits on qoder.com).";
          }
          return buildModelsResponse({
            provider: connection.provider,
            connectionId: connection.id,
            models: catalog.models,
            warning,
          });
        }
        warning = "Failed to fetch Qoder models: no catalog returned (missing/expired credentials or upstream error)";
      } catch (error) {
        warning = `Failed to fetch Qoder models: ${error?.message || ""}`;
        console.log("Failed to fetch Qoder models dynamically, falling back to static:", error?.message);
      }

      // Return an empty dynamic list so the client keeps using the built-in
      // static catalog (same graceful-fallback shape as the Kiro branch above).
      return buildModelsResponse({
        provider: connection.provider,
        connectionId: connection.id,
        models: [],
        warning,
      });
    }

    // AgentRouter: Try live /v1/models with dual auth headers (Bearer + x-api-key + CC wire image).
    // If upstream returns 401/404 or fails, gracefully fall back to default catalog so sync never breaks.
    if (connection.provider === "agentrouter") {
      let warning;
      try {
        const token = connection.apiKey;
        if (token) {
          const headers = {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${token}`,
            "x-api-key": token,
            "User-Agent": "Claude-Code/0.2.29",
            "anthropic-version": "2023-06-01",
            "anthropic-beta": "prompt-caching-2024-07-31,interleaved-thinking-2025-05-14",
            "anthropic-dangerous-direct-browser-access": "true",
            "x-app": "cli",
          };
          const response = await fetch("https://agentrouter.org/v1/models", {
            method: "GET",
            headers,
          });
          if (response.ok) {
            const data = await response.json();
            const models = Array.isArray(data) ? data : data?.data || data?.models || [];
            if (models.length > 0) {
              return buildModelsResponse({
                provider: connection.provider,
                connectionId: connection.id,
                models: models.map((m) => typeof m === "string" ? { id: m, name: m } : { id: m.id || m.name, name: m.name || m.id }),
              });
            }
          } else {
            console.log(`AgentRouter /v1/models returned HTTP ${response.status}, falling back to built-in models.`);
          }
        }
      } catch (error) {
        console.log("AgentRouter models fetch error, falling back to built-in models:", error?.message);
      }

      // Return registered models so UI displays them immediately and cleanly
      const staticModels = PROVIDERS["agentrouter"]?.models || [];
      return buildModelsResponse({
        provider: connection.provider,
        connectionId: connection.id,
        reconcile: false, // upstream failed — static seed is not a live model list
        models: staticModels.map((m) => typeof m === "string" ? { id: m, name: m } : { id: m.id || m.name, name: m.name || m.id, ...m }),
      });
    }

    // Nara: Upstream /v1/models returns 500 / 403 on user keys.
    // Return curated static seed catalog (50 models) directly.
    if (["nara", "nararouter", "bynara", "by-nara"].includes(connection.provider)) {
      const staticModels = PROVIDERS["nara"]?.models || [];
      return buildModelsResponse({
        provider: connection.provider,
        connectionId: connection.id,
        reconcile: false, // curated fallback, never a live upstream list
        models: staticModels
          .map((m) => {
            if (typeof m === "string") return { id: m, name: m };
            const id = m?.id || m?.name;
            if (!id) return null;
            return {
              ...m,
              id,
              name: m.name || id,
            };
          })
          .filter(Boolean),
      });
    }

    // Ollama Cloud: Fetch models from API
    // OpenCode: Fetch models from Zen Free or Zen Go API depending on API key presence
    if (connection.provider === "opencode" || connection.provider === "opencode-zen") {
      let warning;
      try {
        const url = "https://opencode.ai/zen/v1/models";
        const headers = {
          "Content-Type": "application/json",
          "x-opencode-client": "desktop",
          "Authorization": "Bearer public",
        };
        const response = await fetch(url, { headers });
        if (response.ok) {
          const data = await response.json();
          const upstreamModels = parseOpenAIStyleModels(data);
          // The dashboard only advertises the free tier, but the live
          // catalogue is what decides whether a combo member can be served.
          const liveIds = upstreamModels.map((m) => m?.id).filter(Boolean);
          let models = upstreamModels;
          // Keep only free models for OpenCode / OpenCode Zen
          models = models.filter((m) => m.id.endsWith("-free") || m.id === "big-pickle");
          if (models.length > 0) {
            // opencode /zen/v1/models returns no modality — enrich vision/
            // reasoning/context from models.dev (authoritative) so text-only
            // models (e.g. deepseek-v4-flash-free) don't get image_url blocks
            // forwarded upstream (400 "unknown variant image_url"). Fail-open:
            // if models.dev is unreachable, models stay as-is (static table).
            const { enrichModalityFromModelsDev } = await import("open-sse/services/modelsDevModality.js");
            // Normalize before AND after models.dev: upstream truth wins, then
            // models.dev fills the gaps, then any newly-filled fields are
            // normalized again into the canonical shape.
            models = models.map((m) => normalizeUpstreamModel(connection.provider, m));
            await enrichModalityFromModelsDev(models, "opencode");
            models = models.map((m) => normalizeUpstreamModel(connection.provider, m));
            return buildModelsResponse({
              provider: connection.provider,
              connectionId: connection.id,
              models,
              comboIssues: await findComboIssuesForProvider(connection.provider, liveIds),
            });
          }
        } else {
          warning = `Failed to fetch OpenCode models: HTTP ${response.status}`;
        }
      } catch (error) {
        warning = `Failed to fetch OpenCode models: ${error.message}`;
        console.log("Failed to fetch OpenCode models dynamically:", error.message);
      }

      return buildModelsResponse({
        provider: connection.provider,
        connectionId: connection.id,
        models: [],
        warning,
      });
    }

    if (connection.provider === "ollama") {
      let warning;
      try {
        const ollamaService = new OllamaService();
        const accessToken = connection.accessToken || connection.apiKey;

        if (accessToken) {
          try {
            const models = await ollamaService.listAvailableModels(accessToken);
            return buildModelsResponse({
              provider: connection.provider,
              connectionId: connection.id,
              models,
            });
          } catch (error) {
            warning = `Failed to fetch Ollama models: ${error.message}`;
            console.log("Failed to fetch Ollama models dynamically, falling back to static:", error.message);
          }
        } else {
          warning = "No Ollama API key found";
        }
      } catch (error) {
        warning = `Ollama service error: ${error.message}`;
        console.log("Ollama service error:", error.message);
      }

      // Return empty dynamic list so UI falls back to static provider models
      return buildModelsResponse({
        provider: connection.provider,
        connectionId: connection.id,
        models: [],
        warning,
      });
    }

    if (connection.provider === "gemini-cli" || connection.provider === "antigravity") {
      const { accessToken, refreshToken } = connection;
      if (!accessToken) {
        return NextResponse.json({ error: "No valid token found" }, { status: 401 });
      }

      const projectId = connection.projectId || connection.providerSpecificData?.projectId;
      const body = projectId ? { project: projectId } : {};

      const userAgent = connection.provider === "antigravity"
        ? ANTIGRAVITY_IDE_USER_AGENT
        : "google-api-nodejs-client/9.15.1";
      const clientId = connection.provider === "antigravity"
        ? ANTIGRAVITY_CONFIG.clientId
        : GEMINI_CONFIG.clientId;
      const clientSecret = connection.provider === "antigravity"
        ? ANTIGRAVITY_CONFIG.clientSecret
        : GEMINI_CONFIG.clientSecret;

      const fetchModels = async (token) => {
        const headers = {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${token}`,
          "User-Agent": userAgent,
          ...(connection.provider === "antigravity" && {
            "X-Client-Name": "antigravity",
            "X-Client-Version": ANTIGRAVITY_IDE_VERSION,
          }),
        };
        const urls = connection.provider === "antigravity"
          ? [
              "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
              GEMINI_CLI_MODELS_URL,
            ]
          : [GEMINI_CLI_MODELS_URL];

        for (const url of urls) {
          try {
            const res = await fetch(url, {
              method: "POST",
              headers,
              body: JSON.stringify(body),
            });
            if (res.ok || res.status === 401) return res;
          } catch {
            // try next url
          }
        }
        return fetch(urls[0], { method: "POST", headers, body: JSON.stringify(body) });
      };

      let warning;

      try {
        let response = await fetchModels(accessToken);

        // Attempt refresh on 401 when refresh token exists
        if (!response.ok && response.status === 401 && refreshToken) {
          const refreshed = await refreshGoogleToken(refreshToken, clientId, clientSecret);
          if (refreshed?.accessToken) {
            await updateProviderCredentials(connection.id, {
              accessToken: refreshed.accessToken,
              refreshToken: refreshed.refreshToken,
              expiresIn: refreshed.expiresIn,
            });
            response = await fetchModels(refreshed.accessToken);
          }
        }

        if (response.ok) {
          const data = await response.json();
          const models = connection.provider === "antigravity"
            ? parseAntigravityLiveModels(data, PROVIDERS.antigravity?.models)
            : parseGeminiCliModels(data);

          if (models.length > 0) {
            return buildModelsResponse({
              provider: connection.provider,
              connectionId: connection.id,
              models
            });
          }
        } else {
          const errorText = await response.text();
          // This warning reaches the client, so it gets the same sanitized
          // detail as the error paths — never the raw upstream body.
          warning = formatModelsFetchError(response.status, errorText).replace(
            "Failed to fetch models:",
            "Failed to fetch Gemini CLI models:"
          );
          console.log(
            "Failed to fetch Gemini CLI models dynamically, falling back to static:",
            safeLogDetail(response.status, errorText)
          );
        }
      } catch (error) {
        warning = `Failed to fetch Gemini CLI models: ${error.message}`;
        console.log("Failed to fetch Gemini CLI models dynamically, falling back to static:", error.message);
      }

      // Return empty dynamic list so UI falls back to static provider models.
      return buildModelsResponse({
        provider: connection.provider,
        connectionId: connection.id,
        models: [],
        warning,
      });
    }

    if (connection.provider === "ollama-local") {
      const url = `${resolveOllamaLocalHost(connection)}/api/tags`;
      const response = await fetch(url, {
        method: "GET",
        headers: { "Content-Type": "application/json" },
      });
      if (!response.ok) {
        const errorText = await response.text();
        console.log(`Error fetching models from ollama-local:`, safeLogDetail(response.status, errorText));
        return NextResponse.json(
          { error: formatModelsFetchError(response.status, errorText) },
          { status: response.status }
        );
      }
      const data = await response.json();
      // Ollama /api/tags returns { models: [{ name, model, details, ... }] } —
      // no `id` field, so parseOpenAIStyleModels items get dropped by
      // buildModelsResponse's `m.id` filter. Normalize name → id here.
      const raw = data.models || data.data || [];
      const models = raw
        .map((m) => {
          if (typeof m === "string") return { id: m, name: m };
          const id = m.name || m.model || m.id;
          if (!id) return null;
          return {
            id,
            name: m.name || m.id || id,
            size: m.size || 0,
            details: m.details || {},
            contextLength: m.contextLength || m.details?.context_length || 0,
            modified_at: m.modified_at,
          };
        })
        .filter(Boolean);
      return buildModelsResponse({
        provider: connection.provider,
        connectionId: connection.id,
        models,
      });
    }

    let config = PROVIDER_MODELS_CONFIG[connection.provider];
    const pDef = PROVIDERS[connection.provider];

    if (!config && pDef) {
      const baseUrl = pDef.baseUrl || pDef.transport?.baseUrl || "";
      const modelsUrl = pDef.transport?.validateUrl ||
        (baseUrl ? baseUrl.replace(/\/chat\/completions$/, "/models").replace(/\/conversation$/, "/models").replace(/\/messages$/, "/models") : "");

      if (modelsUrl) {
        config = {
          url: modelsUrl,
          method: "GET",
          headers: {
            "Content-Type": "application/json",
            ...(pDef.transport?.headers || pDef.headers || {}),
          },
          authHeader: pDef.authHeader === "x-api-key" ? "x-api-key" : (pDef.authType === "none" ? undefined : "Authorization"),
          authPrefix: pDef.authHeader === "x-api-key" ? "" : (pDef.authType === "none" ? "" : "Bearer "),
          parseResponse: (data) => parseOpenAIStyleModels(data),
        };
      }
    }

    if (!config) {
      const staticModels = pDef?.models || [];
      if (staticModels.length > 0) {
        return buildModelsResponse({
          provider: connection.provider,
          connectionId: connection.id,
          reconcile: false, // upstream failed — static seed is not a live model list
          models: staticModels.map((m) => typeof m === "string" ? { id: m, name: m } : { id: m.id || m.name, name: m.name || m.id, ...m }),
        });
      }
      return NextResponse.json(
        { error: `Provider ${connection.provider} does not support models listing` },
        { status: 400 }
      );
    }

    // Get auth token
    const token = connection.providerSpecificData?.copilotToken || connection.accessToken || connection.apiKey;
    if (!token && !isPublicModelsProvider(connection.provider)) {
      return NextResponse.json({ error: "No valid token found" }, { status: 401 });
    }

    let discoveryWarning;
    if (connection.provider === "codex") {
      const discovery = await resolveCodexDiscoveryVersion();
      config = { ...config, url: `${config.url}?client_version=${encodeURIComponent(discovery.version)}` };
      discoveryWarning = discovery.warning;
    }

    const buildFetchRequest = (authToken, conn = connection) => {
      let requestUrl = config.url;
      if (conn.provider === "qwen") {
        requestUrl = resolveQwenModelsUrl(conn);
      }
      // Cloudflare Workers AI: account-scoped URL needs accountId from PSD.
      if (requestUrl.includes("{accountId}")) {
        const accountId = conn.providerSpecificData?.accountId;
        if (!accountId) {
          throw new Error("cloudflare-ai requires accountId in providerSpecificData");
        }
        requestUrl = requestUrl.replace("{accountId}", encodeURIComponent(accountId));
      }
      if (config.authQuery && authToken) {
        requestUrl += `?${config.authQuery}=${authToken}`;
      }

      const headers = { ...config.headers };
      if (config.authHeader && !config.authQuery && authToken) {
        headers[config.authHeader] = (config.authPrefix || "") + authToken;
      }

      const requestOptions = { method: config.method, headers };
      if (config.body && config.method === "POST") {
        requestOptions.body = JSON.stringify(config.body);
      }

      return { requestUrl, requestOptions };
    };

    let { requestUrl, requestOptions } = buildFetchRequest(token);
    let response;
    try {
      response = await fetch(requestUrl, requestOptions);
    } catch (networkErr) {
      console.log(`Network error fetching models from ${connection.provider}:`, networkErr?.message);
      const staticModels = pDef?.models || [];
      if (staticModels.length > 0) {
        return buildModelsResponse({
          provider: connection.provider,
          connectionId: connection.id,
          reconcile: false, // upstream failed — static seed is not a live model list
          models: staticModels.map((m) => typeof m === "string" ? { id: m, name: m } : { id: m.id || m.name, name: m.name || m.id, ...m }),
        });
      }
      throw networkErr;
    }

    // OAuth providers (xai, qwen, codex, iflow, ...) use short-lived tokens that
    // chat requests refresh but this endpoint historically did not. Refresh and
    // retry once on 401/403; api-key providers have no refreshToken so this is a
    // no-op. github's bearer is a Copilot token minted separately from its OAuth
    // token (refreshing the OAuth token would not mint a new Copilot token), so
    // github is explicitly excluded below and not covered by this generic refresh.
    const usesCopilotToken = !!connection.providerSpecificData?.copilotToken;
    const isGoogleCliProvider = connection.provider === "antigravity" || connection.provider === "gemini-cli";
    const isRefreshableStatus = isGoogleCliProvider ? response.status === 401 : (response.status === 401 || response.status === 403);
    if (
      !response.ok &&
      isRefreshableStatus &&
      connection.refreshToken &&
      !usesCopilotToken
    ) {
      try {
        const refreshed = await refreshProviderCredentials(connection.provider, connection, console);

        if (refreshed?.accessToken) {
          await updateProviderCredentials(connection.id, refreshed);

          const refreshedConn = refreshed.providerSpecificData
            ? {
                ...connection,
                ...refreshed,
                providerSpecificData: {
                  ...connection.providerSpecificData,
                  ...refreshed.providerSpecificData,
                },
              }
            : connection;

          ({ requestUrl, requestOptions } = buildFetchRequest(refreshed.accessToken, refreshedConn));
          response = await fetch(requestUrl, requestOptions);
        }
      } catch (refreshError) {
        console.log(`Error refreshing token for ${connection.provider}:`, refreshError);
      }
    }

    if (!response.ok) {
      const errorText = await response.text();
      console.log(`Error fetching models from ${connection.provider}:`, safeLogDetail(response.status, errorText));
      const staticModels = pDef?.models || [];
      const isPublic = connection.id?.startsWith("public:") || isPublicModelsProvider(connection.provider);
      if (staticModels.length > 0 && isPublic) {
        return buildModelsResponse({
          provider: connection.provider,
          connectionId: connection.id,
          reconcile: false, // upstream failed — static seed is not a live model list
          models: staticModels.map((m) => typeof m === "string" ? { id: m, name: m } : { id: m.id || m.name, name: m.name || m.id, ...m }),
        });
      }
      return NextResponse.json(
        { error: formatModelsFetchError(response.status, errorText) },
        { status: response.status }
      );
    }

    const data = await response.json();
    const parsed = config.parseResponse(data);
    const usedStaticFallback = !(Array.isArray(parsed) && parsed.length > 0);
    let models = usedStaticFallback ? (pDef?.models ? pDef.models.map((m) => ({ ...m })) : []) : [...parsed];

    // zen/go /v1/models returns ids only — no context/modality hints. Enrich
    // from models.dev (authoritative) so the dashboard and /v1/context stop
    // resolving against stale pattern fallbacks, and mirror context_length
    // into contextWindow so the persisted capability row carries both
    // spellings (same as the free opencode special case above).
    if (connection.provider === "opencode-go") {
      // Upstream rich shapes (modalities.input / limit) are normalized first so
      // models.dev only fills what the live catalog omitted.
      models = models.map((m) => normalizeUpstreamModel(connection.provider, m));
      try {
        const { enrichModalityFromModelsDev } = await import("open-sse/services/modelsDevModality.js");
        await enrichModalityFromModelsDev(models, "opencode-go");
      } catch (error) {
        // fail-open: models stay as parsed ids (static table still applies)
        console.log("Failed to enrich opencode-go models from models.dev:", error?.message || error);
      }
      for (const m of models) {
        if (m && typeof m.id === "string" && typeof m.context_length === "number" && m.context_length > 0
          && m.contextWindow === undefined) {
          m.contextWindow = m.context_length;
        }
        if (m && typeof m.id === "string" && typeof m.context_length === "number" && m.context_length > 0
          && m.contextLength === undefined) {
          m.contextLength = m.context_length;
        }
      }
      // Second pass: fold anything models.dev added (maxOutput, pdf, ...) into
      // the canonical fields before buildModelsResponse persists/returns them.
      models = models.map((m) => normalizeUpstreamModel(connection.provider, m));
    }

    // For openai and codex, merge static registry models the upstream /models
    // response does not carry yet, so a freshly released model is selectable
    // before OpenAI lists it upstream. This used to be gated on a `/gpt-6/`
    // regex, which meant every OTHER new model (GPT-6.1 Sol, the gpt-5.6
    // line, gpt-5.5, o1-pro, …) stayed invisible until someone hand-edited the
    // registry AND widened the regex. Merging every unseen static model removes
    // the per-release regex edit; dedup keeps upstream ordering authoritative.
    if ((connection.provider === "openai" || connection.provider === "codex") && pDef?.models) {
      const seen = new Set(models.map((m) => (typeof m === "string" ? m : m.id)));
      for (const sm of pDef.models) {
        const id = typeof sm === "string" ? sm : sm.id;
        if (!id || seen.has(id)) continue;
        seen.add(id);
        models.push(typeof sm === "string" ? { id: sm, name: sm } : { ...sm, id: sm.id, name: sm.name || sm.id });
      }
    }

    return buildModelsResponse({
      provider: connection.provider,
      connectionId: connection.id,
      reconcile: !usedStaticFallback, // empty upstream → static seed, not a live list
      models,
      warning: discoveryWarning,
      ...(usedStaticFallback
        ? {}
        : {
            comboIssues: await findComboIssuesForProvider(
              connection.provider,
              models.map((m) => (typeof m === "string" ? m : m?.id))
            ),
          }),
    });
  } catch (error) {
    console.log("Error fetching provider models:", error);
    return NextResponse.json({ error: "Failed to fetch models" }, { status: 500 });
  }
}
