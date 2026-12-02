import "open-sse/index.js";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import {
  clearProviderStrikes,
  handleProviderQuotaError,
  isQuotaTrackedProvider,
} from "../services/providerQuota.js";
import { cacheClaudeHeaders } from "open-sse/utils/claudeHeaderCache.js";
import { getSettings, updateProviderConnection, getProviderConnections } from "@/lib/localDb";
import { isAccountQualityFailure, updateHealthEma } from "open-sse/services/accountScoring.js";
import { getModelInfo, getComboModels, applyThinkingSuffixToMembers } from "../services/model.js";
import { resolveVirtualAutoCombo } from "open-sse/services/autoCombo/virtualFactory.js";
import { ensureModelContextLoaded } from "../services/modelContext.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { resolveUniversalToolsMode } from "open-sse/translator/concerns/universalToolPrompt.js";
import { DEFAULT_HEADROOM_URL, resolveHeadroomUrl } from "@/lib/headroom/detect";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { isClientAbort } from "open-sse/utils/abort.js";
import { handleComboChat, handleFusionChat, normalizePersistedStrategy, attachRouterDecisionHeader } from "open-sse/services/combo.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { detectFormat } from "open-sse/services/provider.js";
import {
  detectRunawayLoop,
  buildLoopBreakerErrorResponse,
  isLoopBreakerTransientStatus,
  rollbackLoopBreakerBurst,
} from "open-sse/utils/loopBreaker.js";
import { resolveChatSessionAffinityKey, getPinnedConnection, pinConnection } from "open-sse/utils/sessionAffinity.js";
import { trackPendingRequest } from "@/lib/usageDb";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { isRetiredProvider, retiredProviderMessage } from "open-sse/config/retiredProviders.js";
import { detectFormatByEndpoint } from "open-sse/translator/formats.js";
import { splitThinkingSuffix } from "open-sse/translator/concerns/thinkingUnified.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { initConsoleLogCapture } from "@/lib/consoleLogBuffer";

initConsoleLogCapture();

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
export async function handleChat(request, clientRawRequest = null) {
  let body;
  try {
    body = await request.json();
  } catch {
    log.warn("CHAT", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  // Build clientRawRequest for logging (if not provided)
  if (!clientRawRequest) {
    const url = new URL(request.url);
    clientRawRequest = {
      endpoint: url.pathname,
      body,
      headers: Object.fromEntries(request.headers.entries())
    };
  }
  cacheClaudeHeaders(clientRawRequest.headers);

  // Log request endpoint and model
  const url = new URL(request.url);

  // Claude Code sends a "[1m]" suffix on model ids to activate its internal
  // 1M-context registry entry (it does NOT read context_window from /v1/models).
  // z.ai and other upstreams reject the suffix ("Unknown Model"), so strip it
  // here — the suffix is a Claude-Code-side signal, not a real model id part.
  const { model: strippedModel, contextMarker } = stripModelContextMarker(body.model);
  if (contextMarker) {
    body.model = strippedModel;
  }
  const modelStr = body.model;

  // Count messages (support both messages[] and input[] formats)
  const msgCount = body.messages?.length || body.input?.length || 0;
  const toolCount = body.tools?.length || 0;
  const effort = body.reasoning_effort || body.reasoning?.effort || null;
  log.request("POST", `${url.pathname} | ${modelStr} | ${msgCount} msgs${toolCount ? ` | ${toolCount} tools` : ""}${effort ? ` | effort=${effort}` : ""}`);

  // Log API key (masked)
  const authHeader = request.headers.get("Authorization");
  const apiKey = extractApiKey(request);
  if (authHeader && apiKey) {
    const masked = log.maskKey(apiKey);
    log.debug("AUTH", `API Key: ${masked}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    }
    const valid = await isValidApiKey(apiKey);
    if (!valid) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
    }
  }

  if (!modelStr) {
    log.warn("CHAT", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }

  // Bypass naming/warmup requests before combo rotation to avoid wasting rotation slots
  const userAgent = request?.headers?.get("user-agent") || "";
  const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
  if (bypassResponse) return bypassResponse.response || bypassResponse;

  // Runaway Loop Circuit Breaker: stop stuck identical tool/error loops before upstream dispatch (HTTP 400)
  let loopVerdict = null;
  if (settings.loopBreakerEnabled !== false) {
    loopVerdict = detectRunawayLoop({
      body,
      headers: clientRawRequest?.headers || (request?.headers ? Object.fromEntries(request.headers.entries()) : {}),
    });
    if (loopVerdict.tripped) {
      log.warn("LOOP_BREAKER", `Blocked runaway loop (${loopVerdict.reason}, streak=${loopVerdict.streak}) for ${modelStr}`);
      try { trackPendingRequest(modelStr, "gateway", null, false, true); } catch {}
      const sourceFormat = request?.url
        ? (detectFormatByEndpoint(new URL(request.url).pathname, body) || detectFormat(body))
        : detectFormat(body);
      return buildLoopBreakerErrorResponse(loopVerdict, sourceFormat);
    }
  }

  await ensureModelContextLoaded(log);

  // Check if model is a combo (has multiple models with fallback)
  //
  // A thinking-level suffix on a combo name ("9-free(low)") addresses the
  // COMBO, not one of its members: the lookup must use the bare name (the
  // combo is registered under it) and the suffix is handed to every member.
  // Without this the lookup misses, the request falls through to the normal
  // model path and the client gets "No active credentials for provider:
  // openai" — an error about credentials for a model nobody asked for.
  const { base: comboName, suffix: thinkingSuffix } = splitThinkingSuffix(modelStr);
  const comboModels = await getComboModels(comboName);
  let response;
  try {
    if (comboModels) {
      const members = applyThinkingSuffixToMembers(comboModels, thinkingSuffix);
      // Check for combo-specific strategy first, then virtual auto-combo default, then global
      const comboStrategies = settings.comboStrategies || {};
      const comboSpecificStrategy = comboStrategies[comboName]?.fallbackStrategy;
      const virtualStrategy = comboName?.startsWith("auto/") ? (resolveVirtualAutoCombo(comboName)?.strategy || null) : null;
      const comboStrategy = normalizePersistedStrategy(comboSpecificStrategy || virtualStrategy || settings.comboStrategy || "fallback", comboName);

      if (comboStrategy === "fusion") {
        log.info("CHAT", `Combo "${comboName}" with ${members.length} models (strategy: fusion)`);
        response = await handleFusionChat({
          body,
          models: members,
          resolveModelInfo: getModelInfo,
          handleSingleModel: (b, m, isPanel, opts) => {
            let cleanRawReq = clientRawRequest;
            if (isPanel && clientRawRequest) {
              const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
              cleanRawReq = { ...clientRawRequest, body: cleanBody };
            }
            return handleSingleModelChat(b, m, cleanRawReq, request, apiKey, true, 0, {
              ...opts,
              sessionAffinityEnabled: settings.sessionAffinityEnabled !== false,
            });
          },
          log,
          comboName,
          judgeModel: comboStrategies[comboName]?.judgeModel,
          tuning: comboStrategies[comboName]?.fusionTuning,
          signal: request?.signal,
        });
      } else {
        const comboStickyLimit = settings.comboStickyRoundRobinLimit;
        log.info("CHAT", `Combo "${comboName}" with ${members.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
        response = await handleComboChat({
          body,
          models: members,
          resolveModelInfo: getModelInfo,
          handleSingleModel: (b, m, opts) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, true, 0, {
            ...opts,
            sessionAffinityEnabled: settings.sessionAffinityEnabled !== false,
          }),
          log,
          comboName,
          comboStrategy,
          comboStickyLimit,
          getComboConnections: getProviderConnections,
          signal: request?.signal,
        });
      }
    } else {
      // Single model request
      response = await handleSingleModelChat(body, modelStr, clientRawRequest, request, apiKey, false, 0, {
        sessionAffinityEnabled: settings.sessionAffinityEnabled !== false,
      });
    }
  } catch (err) {
    if (loopVerdict?.burstRef) rollbackLoopBreakerBurst(loopVerdict);
    throw err;
  }

  if (loopVerdict?.burstRef && isLoopBreakerTransientStatus(response?.status)) {
    rollbackLoopBreakerBurst(loopVerdict);
  }
  return response;
}

/**
 * Handle single model chat request
 */
async function handleSingleModelChat(body, modelStr, clientRawRequest = null, request = null, apiKey = null, isCombo = false, depth = 0, options = {}) {
  const requestSignals = [request?.signal, options?.signal].filter(Boolean);
  const requestSignal = requestSignals.length ? AbortSignal.any(requestSignals) : undefined;
  const modelInfo = await getModelInfo(modelStr);

  // If provider is null, this might be a combo name - check and handle
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr);
    if (comboModels) {
      if (depth > 2) {
        log.warn("CHAT", `Combo recursion depth exceeded (${depth}) for ${modelStr}`);
        return errorResponse(HTTP_STATUS.BAD_REQUEST, `Combo nesting too deep (${modelStr})`);
      }
      const chatSettings = await getSettings();
      // Check for combo-specific strategy first, then virtual auto-combo default, then global
      const comboStrategies = chatSettings.comboStrategies || {};
      const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
      const virtualStrategy = modelStr?.startsWith("auto/") ? (resolveVirtualAutoCombo(modelStr)?.strategy || null) : null;
      const comboStrategy = normalizePersistedStrategy(comboSpecificStrategy || virtualStrategy || chatSettings.comboStrategy || "fallback", modelStr);

      if (comboStrategy === "fusion") {
        log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
        return handleFusionChat({
          body,
          models: comboModels,
          resolveModelInfo: getModelInfo,
          handleSingleModel: (b, m, isPanel, opts) => {
            let cleanRawReq = clientRawRequest;
            if (isPanel && clientRawRequest) {
              const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
              cleanRawReq = { ...clientRawRequest, body: cleanBody };
            }
            return handleSingleModelChat(b, m, cleanRawReq, request, apiKey, true, depth + 1, {
              ...opts,
              sessionAffinityEnabled: options?.sessionAffinityEnabled,
            });
          },
          log,
          comboName: modelStr,
          judgeModel: comboStrategies[modelStr]?.judgeModel,
          tuning: comboStrategies[modelStr]?.fusionTuning,
          signal: requestSignal,
        });
      }

      const comboStickyLimit = chatSettings.comboStickyRoundRobinLimit;
      log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
      return handleComboChat({
        body,
        models: comboModels,
        resolveModelInfo: getModelInfo,
        handleSingleModel: (b, m, opts) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, true, depth + 1, {
          ...opts,
          sessionAffinityEnabled: options?.sessionAffinityEnabled,
        }),
        log,
        comboName: modelStr,
        comboStrategy,
        comboStickyLimit,
        getComboConnections: getProviderConnections,
        signal: requestSignal,
      });
    }
    log.warn("CHAT", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider, model } = modelInfo;

  if (isRetiredProvider(provider)) {
    log.warn("CHAT", `Retired provider refused: ${provider}`);
    return errorResponse(HTTP_STATUS.GONE, retiredProviderMessage(provider));
  }

  // Log model routing (alias → actual model)
  if (modelStr !== `${provider}/${model}`) {
    log.info("ROUTING", `${modelStr} → ${provider}/${model}`);
  } else {
    log.info("ROUTING", `Provider: ${provider}, Model: ${model}`);
  }

  // Extract userAgent from request
  const userAgent = request?.headers?.get("user-agent") || "";

  const sessionAffinityEnabled = options?.sessionAffinityEnabled !== false;
  const affinityKey = sessionAffinityEnabled
    ? resolveChatSessionAffinityKey({
        headers: clientRawRequest?.headers || (request?.headers ? Object.fromEntries(request.headers.entries()) : {}),
        body,
        provider,
      })
    : null;

  // Try with available accounts (fallback on errors)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;

  while (true) {
    if (requestSignal?.aborted) return errorResponse(499, "Request aborted");
    const preferredConnectionId = affinityKey ? getPinnedConnection(affinityKey, excludeConnectionIds) : null;
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, { preferredConnectionId });

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = lastStatus || Number(credentials.lastErrorCode) || HTTP_STATUS.SERVICE_UNAVAILABLE;
        log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        return unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman);
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `No active credentials for provider: ${provider}`);
        return errorResponse(HTTP_STATUS.NOT_FOUND, `No active credentials for provider: ${provider}`);
      }
      log.warn("CHAT", "No more accounts available", { provider });
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable");
    }

    // Log account selection
    log.info("AUTH", `\x1b[32mUsing ${provider} account: ${credentials.connectionName}\x1b[0m`);

    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    // Ensure real project ID is available for providers that need it (P0 fix: cold miss)
    if ((provider === "antigravity" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
      const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
      if (pid) {
        refreshedCredentials.projectId = pid;
        // Persist to DB in background so subsequent requests have it immediately
        updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
      }
    }

    // Use shared chatCore
    const chatSettings = await getSettings();
    const providerThinking = (chatSettings.providerThinking || {})[provider] || null;
    const candidateSignals = [requestSignal, refreshedCredentials.signal].filter(Boolean);
    const candidateSignal = candidateSignals.length ? AbortSignal.any(candidateSignals) : undefined;
    const dispatchStartedAt = Date.now();
    const result = await handleChatCore({
      body: { ...structuredClone(body), model: `${provider}/${model}` },
      modelInfo: { provider, model },
      credentials: refreshedCredentials,
      log,
      clientRawRequest,
      connectionId: credentials.connectionId,
      userAgent,
      apiKey,
      ccFilterNaming: !!chatSettings.ccFilterNaming,
      rtkEnabled: !!chatSettings.rtkEnabled,
      prunerEnabled: chatSettings.prunerEnabled !== false,
      headroomEnabled: !!chatSettings.headroomEnabled,
      // Prefer compose sidecar URL when settings still say localhost (Docker).
      headroomUrl: resolveHeadroomUrl(chatSettings.headroomUrl || DEFAULT_HEADROOM_URL),
      headroomCompressUserMessages: !!chatSettings.headroomCompressUserMessages,
      thaiSimpleMode: chatSettings.thaiSimpleMode || "off",
      ponytailEnabled: !!chatSettings.ponytailEnabled,
      ponytailLevel: chatSettings.ponytailLevel || "full",
      providerThinking,
      reasoningEffortCap: chatSettings.reasoningEffortCap || "off",
      outboundProxyEnabled: !!chatSettings.outboundProxyEnabled,
      outboundProxyUrl: chatSettings.outboundProxyUrl || "",
      outboundNoProxy: chatSettings.outboundNoProxy || "",
      // Universal tools: resolveUniversalToolsMode is the single source of
      // truth (env set = authoritative; else DB/UI toggle, default "auto").
      // "off" disables the XML tool preamble + shim path (avoids "Content
      // block not found" while the shim is being worked on).
      universalToolsMode: resolveUniversalToolsMode(chatSettings.universalToolsMode),
      // Detect source format by endpoint + body
      sourceFormatOverride: request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null,
      isCombo: isCombo || !!options?.isCombo,
      signal: candidateSignal,
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          ...newCreds,
          existingProviderSpecificData: credentials.providerSpecificData,
          testStatus: "active"
        });
      },
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, model);
        // "Consecutive" strikes: a success clears the breaker for this pair,
        // so three 429s spread over hours do NOT cache-block the account.
        clearProviderStrikes(provider, credentials.connectionId, model);
      }
    });

    if (result.success) {
      if (affinityKey && credentials.connectionId) {
        pinConnection(affinityKey, credentials.connectionId);
      }
      const latencyMs = Date.now() - dispatchStartedAt;
      const emaUpdate = updateHealthEma(credentials._connection, { ok: true, latencyMs, outputTokens: undefined });
      if (Object.keys(emaUpdate).length > 0) {
        updateProviderConnection(credentials.connectionId, emaUpdate).catch((e) => {
          log.warn("AUTH", `health EMA persist failed: ${e.message}`);
        });
      }
      // Stamp the routing decision on single-model responses too. Without this
      // only combo traffic carried X-Router-Decision, so a direct
      // "provider/model" call gave no way to tell which account served it.
      return attachRouterDecisionHeader(result.response, {
        strategy: "direct",
        model: `${provider}/${model}`,
        provider,
        fallbackCount: excludeConnectionIds.size,
        status: "ok",
      });
    }

    // The client is gone. That is not an account failure: marking it parked the
    // proxy pool (30s) and the loop then walked every remaining account, each
    // failing instantly on the same aborted signal — one cancelled request took
    // the whole provider out of rotation (#517). Next aborts with ResponseAborted
    // (not AbortError), so trust the signal itself, not the failure's shape.
    if (isClientAbort(null, candidateSignal) || result.status === 499) {
      return result.response ?? errorResponse(499, "Request aborted");
    }

    // Request validation is independent of account health; trying another
    // account cannot repair the same invalid request.
    if (result.localValidationError) return result.response;

    // 409/429 on quota-tracked providers: consult/refresh the live quota cache
    // (antigravity) or record a strike (ollama, opencode-free) BEFORE locking,
    // so a long window reaches the pre-filter through the cache instead of
    // being capped by the persisted modelLock_* (30min vs a real 80h window).
    let quotaResetMs = null;
    if (isQuotaTrackedProvider(provider) && (result.status === 409 || result.status === 429)) {
      quotaResetMs = await handleProviderQuotaError(
        provider,
        credentials.connectionId, result.status, model,
        credentials.accessToken, credentials.providerSpecificData,
      );
    }
    // Exhausted model blocked by the RAM cache is not persisted as a
    // modelLock_*: the persisted lock is capped at 30 minutes, which would
    // advertise a window far shorter than the real one. The cache carries the
    // true resetAt and the auth pre-filter reads it.
    const cacheBlocked = quotaResetMs != null;
    const { shouldFallback } = cacheBlocked
      ? { shouldFallback: true }
      : await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model, result.resetsAtMs);

    if (isAccountQualityFailure(result.status, result.error)) {
      const latencyMs = Date.now() - dispatchStartedAt;
      const emaUpdate = updateHealthEma(credentials._connection, { ok: false, latencyMs });
      if (Object.keys(emaUpdate).length > 0) {
        updateProviderConnection(credentials.connectionId, emaUpdate).catch((e) => {
          log.warn("AUTH", `health EMA persist failed: ${e.message}`);
        });
      }
    }

    if (shouldFallback) {
      log.warn("AUTH", `Account ${credentials.connectionName} unavailable (${result.status}), trying fallback`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      continue;
    }

    // A LOCAL failure (missing configuration) cannot be fixed by trying
    // another account or another relay — the next attempt fails identically
    // and would take the shared relay out of rotation on the way. Surface it.
    if (result.localProviderError) {
      log.warn("AUTH", `Account ${credentials.connectionName} has a local configuration error — not retrying`);
      return result.response;
    }

    return result.response;
  }
}
