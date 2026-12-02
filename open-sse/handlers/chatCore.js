import { detectFormat, getTargetFormat, resolveTransport } from "../services/provider.js";
import { translateRequest } from "../translator/index.js";
import { applyThinking, captureThinking, parseSuffix, stripThinkingSuffix } from "../translator/concerns/thinkingUnified.js";
import { FORMATS } from "../translator/formats.js";
import { normalizeClaudePassthrough, normalizeClaudeThinkingShape, stripSyntheticClaudeSignatures, sanitizeClaudeTools, anchorClaudeCache } from "../translator/formats/claude.js";
import { COLORS } from "../utils/stream.js";
import { createStreamController } from "../utils/streamHandler.js";
import { refreshWithRetry } from "../services/tokenRefresh.js";
import { createRequestLogger } from "../utils/requestLogger.js";
import { getModelTargetFormat, getModelSupportedFormats, getModelStrip, getModelUpstreamId, getModelType, PROVIDER_ID_TO_ALIAS } from "../config/providerModels.js";
import { PROVIDERS } from "../config/providers.js";
import { createErrorResult, parseUpstreamError, formatProviderError, isLocalProviderError } from "../utils/error.js";
import { isClientAbort } from "../utils/abort.js";
import { HTTP_STATUS } from "../config/runtimeConfig.js";
import { handleBypassRequest } from "../utils/bypassHandler.js";
import { trackPendingRequest, appendRequestLog, saveRequestDetail } from "@/lib/usageDb.js";
import { getExecutor } from "../executors/index.js";
import { isRetiredProvider, retiredProviderMessage } from "../config/retiredProviders.js";
import { buildRequestDetail, extractRequestConfig } from "./chatCore/requestDetail.js";
import { handleForcedSSEToJson } from "./chatCore/sseToJsonHandler.js";
import { handleNonStreamingResponse } from "./chatCore/nonStreamingHandler.js";
import { handleStreamingResponse, buildOnStreamComplete } from "./chatCore/streamingHandler.js";
import { detectClientTool, isNativePassthrough } from "../utils/clientDetector.js";
import { dedupeTools } from "../utils/toolDeduper.js";
import { capTools } from "../utils/toolCap.js";
import { injectCaveman } from "../rtk/caveman.js";
import { injectPonytail } from "../rtk/ponytail.js";
import { injectThaiSimple, normalizeThaiSimpleMode } from "../rtk/thaiSimple.js";
import { shouldInjectUniversalToolPrompt, injectUniversalToolPrompt, stripPrivateToolFields } from "../translator/concerns/universalToolPrompt.js";
import { adaptHistoryForUniversalTools } from "../translator/concerns/historyAdapter.js";
import { compressMessages, formatRtkLog } from "../rtk/index.js";
import { compressWithHeadroom, formatHeadroomLog, formatHeadroomSizeLog, isHeadroomPhantomSavings } from "../rtk/headroom.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { getThinkingLevels } from "../providers/thinkingLevels.js";
import { stripUnsupportedModalities } from "../translator/concerns/modality.js";
import { prefetchRemoteImages } from "../translator/concerns/prefetch.js";
import { pruneMessageHistory } from "../translator/concerns/pruner.js";
import { injectPromptCaching } from "../translator/concerns/promptCache.js";
import { routeByIntent } from "../translator/concerns/intentRouter.js";
import { getCachedResponse, isResponseCacheOptIn } from "../translator/concerns/responseCache.js";
import { getContextFit, contextLimitMessage, estimateRequestTokens, alignTranslatedOutputBudget, reservedOutputTokens } from "../services/requestContext.js";
import { getRequestTimeoutPolicy } from "../utils/requestTimeout.js";

function localValidationResult(message, code, details = {}) {
  if (code === "unsupported_request") message = `Unsupported request: ${message}`;
  const result = createErrorResult(HTTP_STATUS.BAD_REQUEST, message);
  result.localValidationError = true;
  result.response = new Response(JSON.stringify({ error: {
    type: "invalid_request_error", code, message, ...details,
  } }), { status: 400, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } });
  return result;
}

const EFFORT_RANK = {
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
};

const OPENAI_EFFORT_FORMATS = new Set([
  null,
  undefined,
  "openai",
  "openai-low-high-max",
  "kimi",
  "step",
]);

// Only providers/formats whose upstream defaults to medium/high reasoning when
// omitted get an unset-request cap injected; opt-in providers (codebuddy-cn,
// codebuddy-intl, deepseek, etc.) stay untouched on plain non-reasoning traffic.
const UNSET_EFFORT_DEFAULT_PROVIDERS = new Set([
  "openai",
  "azure",
  "codex",
  "grok-cli",
]);

function resolveNormalizedEffortCap(cap) {
  if (typeof cap !== "string") return null;
  const norm = cap.trim().toLowerCase();
  return norm === "low" || norm === "medium" ? norm : null;
}

function isExplicitOffThinking(body, clientThinking = null) {
  if (clientThinking?.mode === "none") return true;
  if (!body || typeof body !== "object") return false;
  for (const raw of [body.reasoning_effort, body.reasoning?.effort, body.output_config?.effort]) {
    if (typeof raw === "string") {
      const v = raw.trim().toLowerCase();
      if (v === "none" || v === "off") return true;
    }
  }
  if (body.thinking?.type === "disabled" || body.enable_thinking === false) return true;
  return false;
}

function clampEffortValue(effort, cap) {
  if (typeof effort !== "string" || !effort.trim()) return cap;
  const norm = effort.trim().toLowerCase();
  if (norm === "none" || norm === "off") return effort;
  if (norm === "auto") return cap;
  const rank = EFFORT_RANK[norm];
  const capRank = EFFORT_RANK[cap];
  if (!rank || !capRank) return effort;
  return rank > capRank ? cap : effort;
}

function resolveModelCapLevel(cap, caps, supportedLevels) {
  // Some models (e.g. pulse-alpha-free, glm-5.3) only accept ["low", "high", "max"]
  // and return HTTP 400 on "medium". Clamp medium cap down to "low" for those SKUs.
  if (caps?.thinkingFormat === "openai-low-high-max" && cap === "medium") {
    return "low";
  }
  if (Array.isArray(supportedLevels) && supportedLevels.length > 0 && !supportedLevels.includes(cap)) {
    const capRank = EFFORT_RANK[cap];
    const rankedActive = supportedLevels
      .filter((lvl) => EFFORT_RANK[lvl])
      .sort((a, b) => EFFORT_RANK[a] - EFFORT_RANK[b]);
    const lower = rankedActive.filter((lvl) => EFFORT_RANK[lvl] <= capRank);
    if (lower.length > 0) return lower[lower.length - 1];
    // Floor-only models (e.g. deepseek ["none", "high", "max"], codebuddy-cn hy4 ["high"])
    // reject "low"/"medium"; clamp to their lowest active supported level instead.
    if (rankedActive.length > 0) return rankedActive[0];
  }
  return cap;
}

function clampPreTranslationEffort(body, cap) {
  if (!body || typeof body !== "object") return;
  if (typeof body.reasoning_effort === "string") {
    body.reasoning_effort = clampEffortValue(body.reasoning_effort, cap);
  }
  if (body.reasoning && typeof body.reasoning === "object" && typeof body.reasoning.effort === "string") {
    body.reasoning = { ...body.reasoning, effort: clampEffortValue(body.reasoning.effort, cap) };
  }
  if (body.output_config && typeof body.output_config === "object" && typeof body.output_config.effort === "string") {
    body.output_config = { ...body.output_config, effort: clampEffortValue(body.output_config.effort, cap) };
  }
}

function applyReasoningEffortCap(translatedBody, cap, { finalFormat, provider, caps }) {
  if (!translatedBody || typeof translatedBody !== "object") return;
  if (finalFormat === FORMATS.CLAUDE) {
    const isAdaptiveClaude = translatedBody.thinking?.type === "adaptive"
      || translatedBody.output_config?.effort !== undefined
      || (caps?.thinkingFormat === "claude-adaptive" && caps?.thinkingCanDisable === false);
    if (isAdaptiveClaude && !PROVIDERS[provider]?.quirks?.dropOutputConfig) {
      const nextEffort = clampEffortValue(translatedBody.output_config?.effort, cap);
      translatedBody.output_config = { ...(translatedBody.output_config || {}), effort: nextEffort };
    }
    return;
  }
  if (finalFormat === FORMATS.OPENAI || finalFormat === FORMATS.OPENAI_RESPONSES || finalFormat === FORMATS.OPENAI_RESPONSE) {
    const isResponses = finalFormat !== FORMATS.OPENAI;
    const hasNestedObj = translatedBody.reasoning && typeof translatedBody.reasoning === "object";
    const hasNestedEffort = hasNestedObj && typeof translatedBody.reasoning.effort === "string";
    const hasEffort = typeof translatedBody.reasoning_effort === "string";
    if (hasEffort) {
      translatedBody.reasoning_effort = clampEffortValue(translatedBody.reasoning_effort, cap);
    }
    if (hasNestedEffort) {
      translatedBody.reasoning = { ...translatedBody.reasoning, effort: clampEffortValue(translatedBody.reasoning.effort, cap) };
    }
    const allowUnsetDefault = UNSET_EFFORT_DEFAULT_PROVIDERS.has(provider)
      && (isResponses
        ? Boolean(caps?.reasoning)
        : Boolean(caps?.reasoning && OPENAI_EFFORT_FORMATS.has(caps?.thinkingFormat)));
    if (!hasEffort && !hasNestedEffort && allowUnsetDefault) {
      if (isResponses && hasNestedObj) {
        translatedBody.reasoning = { ...translatedBody.reasoning, effort: cap };
      } else {
        translatedBody.reasoning_effort = cap;
      }
    }
    return;
  }
  if (finalFormat === FORMATS.GEMINI || finalFormat === FORMATS.GEMINI_CLI || finalFormat === FORMATS.ANTIGRAVITY || finalFormat === FORMATS.VERTEX) {
    const tc = translatedBody.thinkingConfig
      || translatedBody.generationConfig?.thinkingConfig
      || translatedBody.request?.generationConfig?.thinkingConfig;
    if (tc && typeof tc.thinkingLevel === "string") {
      tc.thinkingLevel = clampEffortValue(tc.thinkingLevel, cap);
    }
  }
}


/**
 * Core chat handler - shared between SSE and Worker
 * @param {object} options.body - Request body
 * @param {object} options.modelInfo - { provider, model }
 * @param {object} options.credentials - Provider credentials
 * @param {string} options.sourceFormatOverride - Override detected source format (e.g. "openai-responses")
 */
export async function handleChatCore({ body, modelInfo, credentials, log, onCredentialsRefreshed, onRequestSuccess, onDisconnect, clientRawRequest, connectionId, userAgent, apiKey, ccFilterNaming, rtkEnabled, prunerEnabled, headroomEnabled, headroomUrl, headroomCompressUserMessages, cavemanEnabled, cavemanLevel, ponytailEnabled, ponytailLevel, thaiSimpleMode = "off", sourceFormatOverride, providerThinking, reasoningEffortCap = "off", outboundProxyEnabled, outboundProxyUrl, outboundNoProxy, universalToolsMode, isCombo = false, signal = null }) {
  body = structuredClone(body);
  const clientOutputBudget = { max_tokens: reservedOutputTokens(body) };
  const clientThinking = captureThinking(body) || parseSuffix(body.model).override;
  const clientThinkingBudget = body.thinking?.budget_tokens;
  modelInfo = { ...modelInfo };
  const requestStartTime = Date.now();
  const detailId = `detail_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
  let rtkStats = null;
  let headroomStats = null;
  const headroomDiagnostics = {};
  // Prefer original client model (combo/alias) from the inbound request before routing rewrites body.model
  const clientModel = clientRawRequest?.body?.model || body?.model || null;

  // Opt-in Smart Intent-Based Model Routing
  if (modelInfo && modelInfo.model) {
    const intentResult = routeByIntent(body, modelInfo.model, clientRawRequest?.headers || {});
    if (intentResult.stats.routed) {
      modelInfo.model = intentResult.model;
      log?.info?.("INTENT_ROUTER", intentResult.stats.reason);
    }
  }

  const { provider, model } = modelInfo;

  const sourceFormat = sourceFormatOverride || detectFormat(body);

  // Check for bypass patterns (warmup, skip, cc naming)
  const bypassResponse = handleBypassRequest(body, model, userAgent, ccFilterNaming);
  if (bypassResponse) return bypassResponse;

  // Response Caching Layer (Exact Q&A replay when opt-in header x-888-response-cache is present)
  // Only check cache when opt-in header is present to avoid synchronous JSON clone on hot path
  if (isResponseCacheOptIn(body, clientRawRequest?.headers || {})) {
    const cachedHit = getCachedResponse(body, model, clientRawRequest?.headers || {});
    if (cachedHit && cachedHit.hit) {
      log?.info?.("RESPONSE_CACHE", `Cache HIT for model ${model} (key: ${cachedHit.cacheKey.slice(0, 8)}...)`);
      // Track cache hit in requestDetails for dashboard visibility
      saveRequestDetail(buildRequestDetail({
        provider: provider || "unknown",
        model: model || "unknown",
        clientModel: clientModel || null,
        connectionId: connectionId || undefined,
        timestamp: new Date().toISOString(),
        latency: { ttft: 0, total: 0 },
        tokens: { prompt_tokens: 0, completion_tokens: 0 },
        request: extractRequestConfig(body, body.stream),
        status: "success",
        cacheHit: true,
        cacheKey: cachedHit.cacheKey,
      }, { id: detailId })).catch(() => {});
      return {
        success: true,
        response: new Response(JSON.stringify(cachedHit.cachedResponse), {
          status: HTTP_STATUS.OK,
          headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "X-Cache": "HIT" }
        }),
        cached: true
      };
    }
  }

  const alias = PROVIDER_ID_TO_ALIAS[provider] || provider;
  const modelTargetFormat = getModelTargetFormat(alias, model);
  // Multi-endpoint providers: pick transport matching sourceFormat → zero translation.
  // Per-model guard: only use the transport when the model declares support for that
  // sourceFormat — opencode-go models differ in endpoint support (kimi/glm only do
  // /chat/completions), so without this guard a claude-format request would wrongly
  // route kimi to /messages.
  const modelSupportedFormats = getModelSupportedFormats(alias, model);
  // Scope credentials per request so session IDs and runtime transport don't mutate shared pool
  const requestCredentials = credentials ? Object.assign(Object.create(credentials), {
    rawHeaders: clientRawRequest?.headers || {}
  }) : null;

  const runtimeTransport = resolveTransport(provider, sourceFormat);
  // Per-model guard: when a model declares supportedFormats, only use the
  // sourceFormat-matched transport if that format is declared (opencode-go models
  // differ — kimi/glm only do /chat/completions). Undeclared models keep the
  // upstream default (use the transport), preserving behavior for glm/deepseek/...
  // When the declaration exists but excludes sourceFormat, pick the transport
  // matching the model's FIRST declared format instead of null — falling back to
  // the provider default can pair a /responses URL with chat-shaped body
  // (paid muse-spark: claude client → body translated to {messages}, URL
  // /zen/go/v1/responses → upstream 400 "unknown parameter `messages`").
  const useTransport = (!modelSupportedFormats || modelSupportedFormats.includes(sourceFormat))
    ? runtimeTransport
    : resolveTransport(provider, modelSupportedFormats[0]);
  const targetFormat = modelTargetFormat || useTransport?.format || getTargetFormat(provider, requestCredentials || credentials);
  const clientTool = detectClientTool(clientRawRequest?.headers || {}, body);
  const passthrough = isNativePassthrough(clientTool, provider);
  const nativeClaudePassthrough = clientTool === "claude" && passthrough
    && sourceFormat === FORMATS.CLAUDE && targetFormat === FORMATS.CLAUDE;
  const nativeTransformationsOptIn = String(clientRawRequest?.headers?.["x-888-native-transformations"] || "").toLowerCase() === "true";
  const preserveClaudeClientInput = clientTool === "claude" && sourceFormat === FORMATS.CLAUDE && !nativeTransformationsOptIn;
  // Large requests retain their history/tool results across every provider.
  // Explicitly opting into transformations retains the legacy compression path.
  let preserveRequestInput = preserveClaudeClientInput
    || (estimateRequestTokens(body) >= 100000 && !nativeTransformationsOptIn);
  // RTK is gated separately: it rewrites tool_result text in place and never
  // touches message order or history, so it runs on preserved input by default
  // under built-in lossless mode (`RTK_LOSSY` defaults `off`, leaving raw file
  // content byte-identical). Set `RTK_ON_PRESERVED_INPUT=off` to skip preserved input.
  const rtkPreservedEnv = String(process.env.RTK_ON_PRESERVED_INPUT || "on").trim().toLowerCase();
  const rtkAllowedOnPreservedInput = !(rtkPreservedEnv === "off" || rtkPreservedEnv === "0" || rtkPreservedEnv === "false");
  const preserveNativeClaudeRequest = nativeClaudePassthrough && preserveClaudeClientInput;
  const effectiveUniversalToolsMode = preserveNativeClaudeRequest ? "off" : universalToolsMode;
  if (useTransport && requestCredentials) requestCredentials.runtimeTransport = useTransport;
  const stripList = getModelStrip(alias, model);
  const upstreamModel = getModelUpstreamId(alias, model);

  const contextFit = getContextFit(body, { provider, model: upstreamModel });
  if (contextFit.reason === "context_length_exceeded") {
    log?.warn?.("MODEL_CONTEXT", "Estimated context exceeds declared window; retaining input for authoritative upstream validation.");
    if (!nativeTransformationsOptIn) preserveRequestInput = true;
  }
  if (contextFit.reason === "output_limit_exceeded") {
    const message = contextLimitMessage(contextFit);
    return localValidationResult(message, contextFit.reason, {
      estimated_input_tokens: contextFit.estimatedInputTokens,
      requested_output_tokens: contextFit.reservedOutputTokens,
      context_window: contextFit.contextWindow,
    });
  }
  if (requestCredentials) {
    requestCredentials.requestTimeoutPolicy = getRequestTimeoutPolicy(body);
    requestCredentials.preserveRequestInput = preserveRequestInput;
  }

  // Inject provider-level thinking config override (only if client hasn't set)
  // on/off → extended type (body.thinking), none/low/medium/high → effort type (body.reasoning_effort)
  if (!preserveRequestInput && providerThinking?.mode && providerThinking.mode !== "auto") {
    const mode = providerThinking.mode;
    if (mode === "on" && !body.thinking) {
      console.log("Injecting provider-level thinking config override: on");
      body = { ...body, thinking: { type: "enabled", budget_tokens: 10000 } };
    } else if (mode === "off" && !body.thinking) {
      body = { ...body, thinking: { type: "disabled" } };
    } else if (!body.reasoning_effort) {
      body = { ...body, reasoning_effort: mode };
    }
  }

  const effortCap = resolveNormalizedEffortCap(reasoningEffortCap);
  const explicitOffThinking = isExplicitOffThinking(body, clientThinking);
  const cleanUpstreamModel = stripThinkingSuffix(upstreamModel || model);
  const capModelCaps = getCapabilitiesForModel(provider, cleanUpstreamModel);
  const effectiveEffortCap = effortCap
    ? resolveModelCapLevel(effortCap, capModelCaps, getThinkingLevels(provider, cleanUpstreamModel))
    : null;
  if (!preserveRequestInput && effectiveEffortCap && !explicitOffThinking) {
    clampPreTranslationEffort(body, effectiveEffortCap);
  }

  const clientRequestedStreaming = body.stream === true || (body.stream !== false
    && [FORMATS.ANTIGRAVITY, FORMATS.GEMINI, FORMATS.GEMINI_CLI].includes(sourceFormat));
  const providerRequiresStreaming = PROVIDERS[provider]?.forceStream === true;
  let stream = providerRequiresStreaming ? true : (body.stream !== false);

  // Image generation models require non-streaming (Google v1internal:generateContent)
  const modelType = getModelType(alias, model);
  const isImageGenModel = modelType === "imageGen" || /image|imagen|image-generation/i.test(model);
  if (isImageGenModel && (provider === "antigravity" || provider === "gemini-cli")) {
    stream = false;
  }

  // DeepSeek-TUI: interactive TUI panel sends stream:true and needs SSE.
  // Non-interactive mode (-p flag) sends without stream and can't parse SSE.
  // Only force non-streaming when client didn't explicitly request it.
  const detectedTool = detectClientTool(clientRawRequest?.headers || {}, body);
  if (detectedTool === "deepseek-tui" && body.stream !== true) stream = false;

  // Check client Accept header preference for non-streaming requests
  // This fixes AI SDK compatibility where clients send Accept: application/json
  const acceptHeader = clientRawRequest?.headers?.accept || "";
  const clientPrefersJson = acceptHeader.includes("application/json");
  const clientPrefersSSE = acceptHeader.includes("text/event-stream");
  if (clientPrefersJson && !clientPrefersSSE && body.stream !== true && !providerRequiresStreaming) {
    stream = false;
  }

  const reqLogger = await createRequestLogger(sourceFormat, targetFormat, model);
  if (clientRawRequest) reqLogger.logClientRawRequest(clientRawRequest.endpoint, clientRawRequest.body, clientRawRequest.headers);
  reqLogger.logRawRequest(body);
  log?.debug?.("FORMAT", `${sourceFormat} → ${targetFormat} | stream=${stream}`);

  // Native passthrough: CLI tool and provider are the same ecosystem
  // Skip all translation/normalization — only model and Bearer are swapped
  // Expose raw client headers to translators/executors for session-id resolution
  if (requestCredentials) requestCredentials.rawHeaders = clientRawRequest?.headers || {};
  if (preserveNativeClaudeRequest && requestCredentials) requestCredentials.nativeClaudeFidelity = true;

  // Auto-strip media blocks the model can't read (vision/audio/pdf) before translation.
  if (!passthrough) {
    const caps = getCapabilitiesForModel(provider, model);
    if (!preserveRequestInput && stripUnsupportedModalities(body, sourceFormat, caps)) {
      log?.debug?.("MODALITY", `stripped unsupported media for ${provider}/${model}`);
    }
    // Convert remote image URLs to base64 for targets that can't fetch URLs.
    try {
      const n = await prefetchRemoteImages(body, sourceFormat, targetFormat, { signal });
      if (n > 0) log?.debug?.("MODALITY", `prefetched ${n} remote image(s) for ${targetFormat}`);
    } catch (e) { log?.warn?.("MODALITY", `image prefetch failed: ${e.message}`); }
  }

  let translatedBody;
  let toolNameMap;
  if (passthrough) {
    log?.debug?.("PASSTHROUGH", `${clientTool} → ${provider} | ${preserveNativeClaudeRequest ? "native faithful" : "native transformed"}`);
    translatedBody = preserveNativeClaudeRequest
      ? { ...structuredClone(body), model: stripThinkingSuffix(upstreamModel) }
      : { ...body, model: stripThinkingSuffix(upstreamModel) };
    // Normalize newer Cowork/CC beta shapes (adaptive thinking, mid-conversation system) the API rejects
    if (clientTool === "claude") {
      if (preserveNativeClaudeRequest) {
        // Native fidelity keeps the client body, but a thinking shape the
        // target model rejects is not fidelity — coerce only that field
        // (e.g. claude-haiku-5-5 requires adaptive, not enabled+budget).
        normalizeClaudeThinkingShape(translatedBody, translatedBody.model);
        // Strip synthetic signatures injected by the router during prior combo turns (e.g. with DeepSeek/OpenAI)
        // that Anthropic rejects with 400 "Invalid signature in thinking block".
        stripSyntheticClaudeSignatures(translatedBody);
        sanitizeClaudeTools(translatedBody);
      } else {
        normalizeClaudePassthrough(translatedBody, translatedBody.model);
        applyThinking(FORMATS.CLAUDE, translatedBody.model, translatedBody, provider, captureThinking(body));
      }
    }
  } else {
    try {
      translatedBody = translateRequest(sourceFormat, targetFormat, upstreamModel, body, stream, requestCredentials || credentials, provider, reqLogger, stripList, connectionId, clientTool);
    } catch (error) {
      if (error?.code === "unsupported_request") return localValidationResult(error.message, error.code);
      throw error;
    }
    if (!translatedBody) {
      trackPendingRequest(model, provider, connectionId, false, true);
      return createErrorResult(HTTP_STATUS.BAD_REQUEST, `Failed to translate request for ${sourceFormat} → ${targetFormat}`);
    }
    toolNameMap = translatedBody._toolNameMap;
    delete translatedBody._toolNameMap;
    translatedBody.model = stripThinkingSuffix(upstreamModel);
  }

  // Dedupe duplicate built-in tools when equivalent MCP tools are present (Claude clients only).
  if (!preserveRequestInput && clientTool === "claude" && Array.isArray(translatedBody.tools)) {
    const { tools: deduped, stripped } = dedupeTools(translatedBody.tools);
    if (stripped.length > 0) {
      translatedBody.tools = deduped;
      log?.debug?.("TOOLDEDUP", `stripped ${stripped.length}: ${stripped.slice(0, 3).join(", ")}${stripped.length > 3 ? "..." : ""}`);
    }
  }

  // Cap tools only for providers that DECLARE a hard upstream limit (xAI: 250).
  // There is deliberately no blanket default: the "OpenAI schema allows at most
  // 128 tools" rule that shipped in v0.15.238 was measured against opencode, and
  // both opencode endpoints now accept far more (verified 2026-11-30: 129, 156,
  // 200, 300, 600 and 1200 tools all answer 200). Applying it to every
  // OpenAI-format target silently truncated unrelated providers — live
  // 2026-12-01: `[TOOLCAP] nousresearch: tools 160 → 128`.
  // A provider that DOES enforce a limit still gets its 400 classified as a
  // model-scoped error (errorConfig "maximum number of items is"), so the
  // failure is visible instead of silent.
  const maxTools = PROVIDERS[provider]?.maxTools;
  if (!preserveNativeClaudeRequest && maxTools && Array.isArray(translatedBody.tools)) {
    // Cap, never refuse: refusing made every over-limit agent request (zcode,
    // Claude Code with many MCP servers) fail outright instead of reaching a
    // provider that would have accepted it. The TOOLCAP warn keeps the loss
    // visible.
    const { cappedFrom, cappedTo } = capTools(translatedBody, maxTools);
    if (cappedFrom > cappedTo) {
      log?.warn?.("TOOLCAP", `${provider}: tools ${cappedFrom} → ${cappedTo} (max ${maxTools})`);
    }
  }

  // Token savers: applied at the final body just before dispatch
  // Covers both passthrough (source shape) and translated (target shape) flows
  const finalFormat = passthrough ? sourceFormat : targetFormat;

  // Anthropic rejects a thinking block it cannot verify ("Invalid `signature` in
  // `thinking` block") no matter which client shape produced it. The passthrough
  // branch above only covers a Claude-Code client on a native provider; a plain
  // /v1/messages caller, or a request translated from OpenAI, reached dispatch
  // with the fabricated signature still in place (live 2026-11-30).
  if (finalFormat === FORMATS.CLAUDE) {
    stripSyntheticClaudeSignatures(translatedBody);
  }

  // TTS models don't support tool messages/function calling
  if (!preserveNativeClaudeRequest && getModelType(alias, model) === "tts" && translatedBody.messages) {
    if (preserveRequestInput && (translatedBody.tools?.length || translatedBody.messages.some(msg => msg.role === "tool"))) {
      return localValidationResult("This speech model cannot preserve a tool conversation. Select a model supporting tool calls.", "unsupported_request");
    }
    translatedBody.messages = translatedBody.messages.filter(msg => msg.role !== "tool");
    delete translatedBody.tools;
  }

  let prunerStats = null;

  // Context Pruner: atomic middle-out pruning when prompt tokens exceed model context budget
  if (!preserveRequestInput && prunerEnabled !== false) {
    pruneMessageHistory(translatedBody, provider, upstreamModel);
    prunerStats = translatedBody._prunerStats || null;
  }
  if (!preserveRequestInput) {
    delete translatedBody._pruned;
    delete translatedBody._omittedTurns;
    delete translatedBody._prunerStats;
  }

  // RTK: compress tool_result content. Runs on preserved input by default in
  // built-in lossless mode (raw file content stays byte-identical; only safe
  // format-only filters run unless `RTK_LOSSY=on`). Opt out via `RTK_ON_PRESERVED_INPUT=off`.
  if (!preserveRequestInput || rtkAllowedOnPreservedInput) {
    rtkStats = compressMessages(translatedBody, rtkEnabled);
  }
  const rtkLine = formatRtkLog(rtkStats);
  if (rtkLine) console.log(rtkLine);

  // Headroom: optional external proxy compression; fail open if proxy is absent.
  if (!preserveRequestInput) {
    headroomStats = await compressWithHeadroom(translatedBody, { enabled: headroomEnabled, url: headroomUrl, model: upstreamModel, format: finalFormat, compressUserMessages: headroomCompressUserMessages, diagnostics: headroomDiagnostics });
  }
  const headroomLine = formatHeadroomLog(headroomStats);
  const headroomSizeLine = formatHeadroomSizeLog(headroomDiagnostics);
  if (headroomLine) {
    log?.info?.("HEADROOM", `${headroomLine}${headroomSizeLine ? ` | ${headroomSizeLine}` : ""}`);
    if (isHeadroomPhantomSavings(headroomStats, headroomDiagnostics)) {
      log?.warn?.("HEADROOM", `reported token delta, but outbound JSON shrank <5%; provider may bill near-original payload | ${headroomSizeLine}`);
    }
  } else if (preserveRequestInput && headroomEnabled) {
    log?.debug?.("HEADROOM", "skipped to preserve request input");
  } else if (headroomEnabled) log?.warn?.("HEADROOM", `skipped: ${headroomDiagnostics.reason || "compression unavailable"}${headroomDiagnostics.endpoint ? ` (${headroomDiagnostics.endpoint})` : ""}`);

  // Caveman: inject terse-style system prompt
  if (!preserveRequestInput && cavemanEnabled && cavemanLevel) {
    injectCaveman(translatedBody, finalFormat, cavemanLevel);
    log?.debug?.("CAVEMAN", `${cavemanLevel} | ${finalFormat}`);
  }

  // Ponytail: inject lazy-senior-dev system prompt
  if (!preserveRequestInput && ponytailEnabled && ponytailLevel) {
    injectPonytail(translatedBody, finalFormat, ponytailLevel);
    log?.debug?.("PONYTAIL", `${ponytailLevel} | ${finalFormat}`);
  }

  // Optimized Thai Simple output style (cache-safe: respects Claude passthrough, Hermes SOUL/auto-skip, JSON schema, and existing Thai rules)
  if (injectThaiSimple(translatedBody, finalFormat, {
    mode: thaiSimpleMode,
    originalBody: body,
    clientTool,
    preserveClaudeClientInput,
    headers: clientRawRequest?.headers || {},
  })) {
    log?.debug?.("THAI_SIMPLE", `${normalizeThaiSimpleMode(thaiSimpleMode)} | ${finalFormat}`);
  }

  // Auto Prompt Caching: inject cache_control or normalize static prefix
  if (!preserveRequestInput && injectPromptCaching(translatedBody, finalFormat)) {
    log?.debug?.("PROMPTCACHE", `injected prompt cache controls for ${finalFormat}`);
  }

  // Universal Tool Call Engine: inject XML preamble & adapt history for non-tool models
  const modelCaps = getCapabilitiesForModel(provider, model);
  if (!preserveNativeClaudeRequest && shouldInjectUniversalToolPrompt(translatedBody, { provider, model: upstreamModel, capabilities: modelCaps }, { universalToolsMode: effectiveUniversalToolsMode })) {
    adaptHistoryForUniversalTools(translatedBody, log);
    injectUniversalToolPrompt(translatedBody);
    log?.info?.("TOOLSHIM", `injected universal tool preamble for model ${upstreamModel}`);
  }

  // Pin cache breakpoints to the final body — every saver above can reshape
  // system/tools/messages, and a stale anchor costs a full prefix rewrite.
  if (!preserveRequestInput && finalFormat === "claude") anchorClaudeCache(translatedBody);

  // Preserve explicit reservations; constrain only gateway-generated defaults.
  alignTranslatedOutputBudget(translatedBody, clientOutputBudget, { provider, model: upstreamModel });
  // OpenAI-compatible upstreams reject a body carrying both max_tokens and
  // max_completion_tokens ("cannot be set together"). Clients and our own
  // alignTranslatedOutputBudget (which preserves whatever was present) can
  // leave both set, so keep the modern max_completion_tokens and drop the
  // redundant max_tokens before the request leaves the gateway. Claude-format
  // traffic uses max_tokens only and is left untouched.
  if ((finalFormat === FORMATS.OPENAI || finalFormat === FORMATS.OPENAI_RESPONSES)
      && translatedBody && typeof translatedBody === "object"
      && translatedBody.max_tokens !== undefined
      && translatedBody.max_completion_tokens !== undefined) {
    delete translatedBody.max_tokens;
  }
  // Generated Claude thinking must fit the preserved client reservation.
  // Explicit client thinking remains upstream-validated without alteration.
  if (finalFormat === FORMATS.CLAUDE && !clientThinkingBudget
    && translatedBody.thinking?.budget_tokens >= translatedBody.max_tokens) {
    if (translatedBody.max_tokens > 1024) translatedBody.thinking.budget_tokens = translatedBody.max_tokens - 1;
    else delete translatedBody.thinking;
  }

  // Bound server-injected adaptive Claude effort to preserved client max_tokens so
  // adaptive thinking cannot consume the entire output budget and yield <think></think>.
  // Clamp small budgets to effort:"low" rather than injecting thinking.type:"disabled",
  // because newer adaptive models (e.g. claude-sonnet-5-5) reject "disabled" with HTTP 400.
  if (!preserveRequestInput && finalFormat === FORMATS.CLAUDE && !clientThinking
    && Number.isFinite(translatedBody.max_tokens) && translatedBody.max_tokens > 0
    && (translatedBody.thinking?.type === "adaptive" || translatedBody.output_config?.effort)) {
    if (translatedBody.max_tokens <= 8192) {
      translatedBody.output_config = { ...(translatedBody.output_config || {}), effort: "low" };
    } else if (translatedBody.max_tokens <= 24576
      && (translatedBody.output_config?.effort === "max" || translatedBody.output_config?.effort === "high")) {
      translatedBody.output_config = { ...(translatedBody.output_config || {}), effort: "medium" };
    }
  }
  if (!preserveRequestInput && effectiveEffortCap && !explicitOffThinking && !isExplicitOffThinking(translatedBody, null)) {
    applyReasoningEffortCap(translatedBody, effectiveEffortCap, { finalFormat, provider, caps: capModelCaps });
  }
  // Gemini selects model and streaming through its URL, not JSON fields.
  if (finalFormat === FORMATS.GEMINI) {
    delete translatedBody.stream;
    delete translatedBody.model;
  }

  // Formats that accept a top-level `stream` boolean in the request body.
  // Google formats (Gemini, Antigravity, Vertex) and AWS Kiro reject `stream` in payload with HTTP 400.
  const formatsWithBodyStream = new Set([
    FORMATS.CLAUDE,
    FORMATS.OPENAI,
    FORMATS.OPENAI_RESPONSES,
    FORMATS.OPENAI_RESPONSE,
    FORMATS.OLLAMA,
    FORMATS.COMMANDCODE,
  ]);

  // Ensure stream flag on translated body matches resolved streaming mode and target format capability
  if (translatedBody && typeof translatedBody === "object") {
    if (formatsWithBodyStream.has(finalFormat)) {
      if (stream && translatedBody.stream === undefined) {
        translatedBody.stream = true;
      } else if (!stream && translatedBody.stream === true) {
        delete translatedBody.stream;
      }
    } else {
      delete translatedBody.stream;
    }
  }
  // Validate the actual outbound budget as well as the original client budget.
  const outboundFit = getContextFit(translatedBody, { provider, model: upstreamModel });
  if (outboundFit.reason === "output_limit_exceeded") {
    return localValidationResult(contextLimitMessage(outboundFit), outboundFit.reason);
  }

  if (isRetiredProvider(provider)) {
    return createErrorResult(HTTP_STATUS.GONE, retiredProviderMessage(provider));
  }

  const executor = getExecutor(provider);
  trackPendingRequest(model, provider, connectionId, true);
  appendRequestLog({ model, provider, connectionId, status: "PENDING" }).catch(() => { });

  const msgCount = translatedBody.messages?.length || translatedBody.input?.length || translatedBody.contents?.length || translatedBody.request?.contents?.length || 0;
  log?.debug?.("REQUEST", `${provider.toUpperCase()} | ${model} | ${msgCount} msgs`);

  const streamController = createStreamController({
    onDisconnect: (reason) => {
      trackPendingRequest(model, provider, connectionId, false);
      if (onDisconnect) onDisconnect(reason);
    },
    onError: () => trackPendingRequest(model, provider, connectionId, false),
    log, provider, model, signal
  });

  const connProxyEnabled = credentials?.providerSpecificData?.connectionProxyEnabled === true;
  const connProxyUrl = credentials?.providerSpecificData?.connectionProxyUrl || "";
  const connNoProxy = credentials?.providerSpecificData?.connectionNoProxy || "";

  const useGlobalProxy = !connProxyUrl && outboundProxyEnabled && outboundProxyUrl;

  const proxyOptions = {
    connectionProxyEnabled: connProxyEnabled || Boolean(useGlobalProxy),
    connectionProxyUrl: connProxyUrl || (useGlobalProxy ? outboundProxyUrl : ""),
    connectionNoProxy: connNoProxy || (useGlobalProxy ? outboundNoProxy : ""),
    vercelRelayUrl: credentials?.providerSpecificData?.vercelRelayUrl || "",
  };

  if (proxyOptions.vercelRelayUrl) {
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    const poolId = credentials?.providerSpecificData?.connectionProxyPoolId || "none";
    log?.info?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | pool=${poolId} | vercel-relay=${proxyOptions.vercelRelayUrl}`);
  } else if (proxyOptions.connectionProxyEnabled && proxyOptions.connectionProxyUrl) {
    let maskedProxyUrl = proxyOptions.connectionProxyUrl;
    try {
      const parsed = new URL(proxyOptions.connectionProxyUrl);
      const host = parsed.hostname || "";
      const port = parsed.port ? `:${parsed.port}` : "";
      const protocol = parsed.protocol || "http:";
      maskedProxyUrl = `${protocol}//${host}${port}`;
    } catch {
      // Keep raw if URL parsing fails
    }

    const poolId = credentials?.providerSpecificData?.connectionProxyPoolId || "none";
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    log?.info?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | pool=${poolId} | url=${maskedProxyUrl}`);
  }

  if (proxyOptions.connectionProxyEnabled && proxyOptions.connectionNoProxy) {
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    log?.debug?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | no_proxy=${proxyOptions.connectionNoProxy}`);
  }

  // Execute request
  let providerResponse, providerUrl, providerHeaders, finalBody;
  const upstreamPayload = preserveNativeClaudeRequest ? translatedBody : stripPrivateToolFields({ ...translatedBody });
  if (provider === "claude" && upstreamPayload?.tools) sanitizeClaudeTools(upstreamPayload);
  const effectiveModel = upstreamModel || model;
  const execCredentials = requestCredentials || credentials;
  try {
    const result = await executor.execute({ model: effectiveModel, body: upstreamPayload, stream, credentials: execCredentials, signal: streamController.signal, log, proxyOptions, isCombo });
    providerResponse = result.response;
    providerUrl = result.url;
    providerHeaders = result.headers;
    finalBody = result.transformedBody;
    if (result.toolNameMap || finalBody?._toolNameMap) {
      const map = result.toolNameMap || finalBody._toolNameMap;
      if (!toolNameMap) {
        toolNameMap = new Map(map);
      } else {
        for (const [k, v] of map) toolNameMap.set(k, v);
      }
      if (finalBody?._toolNameMap) delete finalBody._toolNameMap;
    }
    reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
  } catch (error) {
    // The client going away is a 499, not a provider failure. Next aborts the
    // request signal with ResponseAborted (not AbortError), so trust the signal
    // too — otherwise it is logged and classified as a 502 "Unknown error" (#517).
    const clientAborted = isClientAbort(error, signal);
    const isUpstreamTimeout = !clientAborted && (error?.code === "UPSTREAM_TIMEOUT" || error?.status === HTTP_STATUS.GATEWAY_TIMEOUT);
    const failureStatus = clientAborted ? 499 : (isUpstreamTimeout ? HTTP_STATUS.GATEWAY_TIMEOUT : HTTP_STATUS.BAD_GATEWAY);
    trackPendingRequest(model, provider, connectionId, false, true);
    appendRequestLog({ model, provider, connectionId, status: `FAILED ${failureStatus}` }).catch(() => { });
    saveRequestDetail(buildRequestDetail({
      provider, model, connectionId, clientModel,
      latency: { ttft: 0, total: Date.now() - requestStartTime },
      tokens: { prompt_tokens: 0, completion_tokens: 0 },
      request: extractRequestConfig(body, stream),
      providerRequest: translatedBody || null,
      response: { error: error.message || String(error), status: failureStatus, thinking: null },
      status: "error",
      prunerStats,
      rtkStats,
      headroomStats,
      headroomDiagnostics
    }, { id: detailId })).catch(() => { });

    if (clientAborted) {
      streamController.handleError(error);
      return createErrorResult(499, "Request aborted");
    }
    const errMsg = formatProviderError(error, provider, model, failureStatus);
    console.log(`${COLORS.red}[ERROR] ${errMsg}${COLORS.reset}`);
    const localResult = createErrorResult(failureStatus, errMsg);
    // A LOCAL failure (missing configuration) never reached the upstream, so
    // it says nothing about the relay and cannot be fixed by trying another
    // one. Flag it so the caller neither parks the pool nor rotates.
    if (error?.localProviderError || isLocalProviderError(error?.message)) {
      localResult.localProviderError = true;
    }
    return localResult;
  }

  // Handle 401/403 - try token refresh (skip for noAuth providers)
  if (!executor.noAuth && (providerResponse.status === HTTP_STATUS.UNAUTHORIZED || providerResponse.status === HTTP_STATUS.FORBIDDEN)) {
    try {
      const newCredentials = await refreshWithRetry(() => executor.refreshCredentials(credentials, log), 3, log);
      if (newCredentials?.accessToken || newCredentials?.copilotToken) {
        log?.info?.("TOKEN", `${provider.toUpperCase()} | refreshed`);
        if (credentials) Object.assign(credentials, newCredentials);
        if (requestCredentials) Object.assign(requestCredentials, newCredentials);
        if (onCredentialsRefreshed) {
          try { await onCredentialsRefreshed(newCredentials); } catch (e) { log?.warn?.("TOKEN", `onCredentialsRefreshed failed: ${e.message}`); }
        }
        try {
          const retryResult = await executor.execute({ model: effectiveModel, body: upstreamPayload, stream, credentials: execCredentials, signal: streamController.signal, log, proxyOptions });
          if (retryResult.response.ok) { providerResponse = retryResult.response; providerUrl = retryResult.url; }
        } catch { log?.warn?.("TOKEN", `${provider.toUpperCase()} | retry after refresh failed`); }
      } else {
        log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh failed`);
      }
    } catch (e) {
      log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh threw: ${e.message}`);
    }
  }

  // Provider returned error
  if (!providerResponse.ok) {
    trackPendingRequest(model, provider, connectionId, false, true);
    const { statusCode, message, resetsAtMs } = await parseUpstreamError(providerResponse, executor);
    appendRequestLog({ model, provider, connectionId, status: `FAILED ${statusCode}` }).catch(() => { });
    saveRequestDetail(buildRequestDetail({
      provider, model, connectionId, clientModel,
      latency: { ttft: 0, total: Date.now() - requestStartTime },
      tokens: { prompt_tokens: 0, completion_tokens: 0 },
      request: extractRequestConfig(body, stream),
      providerRequest: finalBody || translatedBody || null,
      response: { error: message, status: statusCode, thinking: null },
      status: "error",
      prunerStats,
      rtkStats,
      headroomStats,
      headroomDiagnostics
    }, { id: detailId })).catch(() => { });

    const errMsg = formatProviderError(new Error(message), provider, model, statusCode);
    console.log(`${COLORS.red}[ERROR] ${errMsg}${COLORS.reset}`);
    reqLogger.logError(new Error(message), finalBody || translatedBody);
    return createErrorResult(statusCode, errMsg, resetsAtMs);
  }

  const sharedCtx = {
    provider, model, body, stream, translatedBody, finalBody, requestStartTime, connectionId, apiKey, clientRawRequest, onRequestSuccess,
    prunerStats, rtkStats, headroomStats, headroomDiagnostics, detailId, clientModel, universalToolsMode: effectiveUniversalToolsMode,
  };
  const appendLog = (extra) => appendRequestLog({ model, provider, connectionId, ...extra }).catch(() => { });
  const trackDone = () => trackPendingRequest(model, provider, connectionId, false);

  // Provider forced streaming but client wants JSON
  if (!clientRequestedStreaming && providerRequiresStreaming) {
    const result = await handleForcedSSEToJson({ ...sharedCtx, providerResponse, sourceFormat, targetFormat, trackDone, appendLog });
    if (result) { streamController.handleComplete(); return result; }
  }

  // True non-streaming response
  if (!stream) {
    const result = await handleNonStreamingResponse({ ...sharedCtx, providerResponse, sourceFormat, targetFormat, reqLogger, log, toolNameMap, trackDone, appendLog });
    streamController.handleComplete();
    return result;
  }

  // Streaming response
  const { onStreamComplete, streamDetailId } = buildOnStreamComplete({ ...sharedCtx });
  return handleStreamingResponse({ ...sharedCtx, providerResponse, sourceFormat, targetFormat, userAgent, reqLogger, log, toolNameMap, streamController, onStreamComplete, streamDetailId });
}

export function isTokenExpiringSoon(expiresAt, bufferMs = 5 * 60 * 1000) {
  if (!expiresAt) return false;
  return new Date(expiresAt).getTime() - Date.now() < bufferMs;
}
