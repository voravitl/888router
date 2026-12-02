// Re-export from open-sse with localDb integration
import { getModelAliases, getComboByName, getProviderNodes } from "@/lib/localDb";
import { AI_PROVIDERS, ALIAS_TO_ID } from "@/shared/constants/providers";
import { parseModel as parseModelCore, resolveModelAliasFromMap, getModelInfoCore, resolveProviderAlias } from "open-sse/services/model.js";
import { splitThinkingSuffix } from "open-sse/translator/concerns/thinkingUnified.js";
import REGISTRY from "open-sse/providers/registry/index.js";

// Local provider alias overrides (HMR-friendly, applied on top of open-sse map)
const LOCAL_PROVIDER_ALIASES = {
  xmtp: "xiaomi-tokenplan",
  "xiaomi-tokenplan": "xiaomi-tokenplan",
};

const RESERVED_PROVIDER_PREFIXES = new Set(Object.keys(LOCAL_PROVIDER_ALIASES));
for (const entry of REGISTRY) {
  RESERVED_PROVIDER_PREFIXES.add(entry.id);
  if (entry.alias) RESERVED_PROVIDER_PREFIXES.add(entry.alias);
  for (const alias of entry.aliases || []) RESERVED_PROVIDER_PREFIXES.add(alias);
}

export function parseModel(modelStr) {
  const parsed = parseModelCore(modelStr);
  if (parsed?.providerAlias && LOCAL_PROVIDER_ALIASES[parsed.providerAlias]) {
    return { ...parsed, provider: LOCAL_PROVIDER_ALIASES[parsed.providerAlias] };
  }
  return parsed;
}

/**
 * Resolve model alias from localDb
 */
export async function resolveModelAlias(alias) {
  const aliases = await getModelAliases();
  return resolveModelAliasFromMap(alias, aliases);
}

/**
 * Get full model info (parse or resolve)
 */
export async function getModelInfo(modelStr) {
  if (!modelStr) return { provider: null, model: null };

  if (modelStr.startsWith("auto/")) {
    return { provider: null, model: modelStr };
  }

  // Check if modelStr itself is a saved combo name
  if (!modelStr.includes("/")) {
    const directCombo = await getComboByName(modelStr);
    if (directCombo) {
      return { provider: null, model: modelStr };
    }
  }

  const parsed = parseModel(modelStr);

  if (!parsed.isAlias) {
    // Provider-node prefixes are user-defined. They must not override built-in
    // provider ids/aliases such as `cf`, `cloudflare-ai`, `openai`, or `hf`.
    if (!RESERVED_PROVIDER_PREFIXES.has(parsed.providerAlias)) {
      const openaiNodes = await getProviderNodes({ type: "openai-compatible" });
      const matchedOpenAI = openaiNodes.find((node) => node.prefix === parsed.providerAlias);
      if (matchedOpenAI) {
        return { provider: matchedOpenAI.id, model: parsed.model };
      }

      const anthropicNodes = await getProviderNodes({ type: "anthropic-compatible" });
      const matchedAnthropic = anthropicNodes.find((node) => node.prefix === parsed.providerAlias);
      if (matchedAnthropic) {
        return { provider: matchedAnthropic.id, model: parsed.model };
      }

      const embeddingNodes = await getProviderNodes({ type: "custom-embedding" });
      const matchedEmbedding = embeddingNodes.find((node) => node.prefix === parsed.providerAlias);
      if (matchedEmbedding) {
        return { provider: matchedEmbedding.id, model: parsed.model };
      }
    }
    return {
      provider: parsed.provider,
      model: parsed.model
    };
  }

  // Check if this is a combo name before resolving as alias
  // This prevents combo names from being incorrectly routed to providers
  const combo = await getComboByName(parsed.model);
  if (combo) {
    // Return null provider to signal this should be handled as combo
    // The caller (handleChat) will detect this and handle it as combo
    return { provider: null, model: parsed.model };
  }

  return getModelInfoCore(modelStr, getModelAliases);
}

/**
 * Check if model is a combo and get models list
 * @returns {Promise<string[]|null>} Array of models or null if not a combo
 */
// `getScopedDynamicCapabilities` is identity-stable across dynamic imports
// (same module namespace object), so re-installing it per request is a no-op
// and does not reset the factory's hydration flag. Two dynamic imports per
// request avoid a circular dependency with open-sse/...; the runtime cost is
// a single resolved promise per call.
// Apply a thinking suffix to every member of a combo.
//
// A suffix on a combo name ("9-free(low)") addresses the COMBO, so each member
// has to receive it. Any suffix a member already carries is replaced, not
// stacked — "cc/claude-opus-4-8(high)(low)" is not a thing.
export function applyThinkingSuffixToMembers(members, suffix) {
  if (!suffix || !Array.isArray(members)) return members;
  return members.map((m) => `${splitThinkingSuffix(m).base}${suffix}`);
}

export async function getComboModels(modelStr) {
  if (modelStr && modelStr.startsWith("auto/")) {
    const {
      resolveVirtualAutoCombo,
      setDynamicCapabilitiesHydrator,
      filterAutoComboModelsByRuntime,
    } = await import("open-sse/services/autoCombo/virtualFactory.js");
    const { getScopedDynamicCapabilities } = await import(
      "open-sse/providers/capabilities.js"
    );
    const {
      OPENCODE_FREE_NOTRAIN_COMBO_NAMES,
      ensureOpenCodeFreeNoTrainFresh,
    } = await import("open-sse/services/opencodeFreeNoTrain.js");
    if (OPENCODE_FREE_NOTRAIN_COMBO_NAMES.has(modelStr)) {
      try {
        await ensureOpenCodeFreeNoTrainFresh();
      } catch {}
    }
    setDynamicCapabilitiesHydrator(getScopedDynamicCapabilities);
    const virtual = resolveVirtualAutoCombo(modelStr);
    if (virtual && virtual.models && virtual.models.length > 0) {
      let connections = [];
      let syncedModels = {};
      try {
        const localDb = await import("@/lib/localDb");
        if (typeof localDb?.getProviderConnections === "function") {
          const rawConns = await localDb.getProviderConnections();
          if (Array.isArray(rawConns)) {
            connections = rawConns.filter((c) => c && c.isActive !== false);
          }
        }
      } catch {}
      try {
        const dbMod = await import("@/lib/db");
        if (typeof dbMod?.getSyncedModelsMap === "function") {
          const rawSynced = await dbMod.getSyncedModelsMap();
          if (rawSynced && typeof rawSynced === "object") syncedModels = rawSynced;
        }
      } catch {}

      const activeProviders = new Set();
      if (connections.length > 0) {
        for (const conn of connections) {
          if (!conn?.provider) continue;
          activeProviders.add(conn.provider);
          activeProviders.add(ALIAS_TO_ID[conn.provider] || conn.provider);
        }
        for (const [pid, def] of Object.entries(AI_PROVIDERS)) {
          if (def?.noAuth && def?.hasFree) {
            activeProviders.add(pid);
            activeProviders.add(ALIAS_TO_ID[pid] || pid);
          }
        }
      }

      return filterAutoComboModelsByRuntime(virtual.models, {
        connections,
        syncedModels,
        activeProviders,
        skipSyncedModelsCheck: Boolean(virtual.liveCatalog),
      });
    }
  }

  // Only check if it's not in provider/model format
  if (modelStr.includes("/")) return null;

  const combo = await getComboByName(modelStr);
  if (combo && combo.models && combo.models.length > 0) {
    // Drop dead members (deprecated/removed from the registry) so a manual combo
    // behaves like an auto combo: stale members are skipped instead of being
    // retried every request and 400/410-ing before their 30s lock kicks in.
    const alive = combo.models.filter((m) => {
      if (typeof m !== "string") return true;
      if (m.startsWith("auto/")) return true;
      const slash = m.indexOf("/");
      if (slash <= 0) return true; // bare name / combo reference: leave alone
      const provider = m.slice(0, slash);
      // Resolve aliases (ocg, kr, cx, ...) to canonical provider id.
      const providerId = resolveProviderAlias(provider);
      return REGISTRY.some((p) => p.id === providerId);
    });
    return alive.length > 0 ? alive : null;
  }
  return null;
}
