import { HTTP_STATUS, RETRY_CONFIG, DEFAULT_RETRY_CONFIG, resolveRetryEntry, FETCH_CONNECT_TIMEOUT_MS, COMBO_CONNECT_TIMEOUT_CAP_MS } from "../config/runtimeConfig.js";
import { shouldRefreshCredentials } from "../services/oauthCredentialManager.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { dbg } from "../utils/debugLog.js";
import { isClientAbort } from "../utils/abort.js";
import { ANTHROPIC_API_VERSION, OPENAI_COMPAT_BASE, ANTHROPIC_COMPAT_BASE, selectAnthropicBeta } from "../providers/shared.js";
import { resolveOpenAICompatibleApiType } from "../services/provider.js";
import { getRequestTimeoutPolicy } from "../utils/requestTimeout.js";

/**
 * BaseExecutor - Base class for provider executors
 */
export class BaseExecutor {
  constructor(provider, config) {
    this.provider = provider;
    this.config = config;
    this.noAuth = config?.noAuth || false;
  }

  getProvider() {
    return this.provider;
  }

  getBaseUrls() {
    return this.config.baseUrls || (this.config.baseUrl ? [this.config.baseUrl] : []);
  }

  getFallbackCount() {
    return this.getBaseUrls().length || 1;
  }

  buildUrl(model, stream, urlIndex = 0, credentials = null) {
    if (this.provider?.startsWith?.("openai-compatible-")) {
      const baseUrl = credentials?.providerSpecificData?.baseUrl || OPENAI_COMPAT_BASE;
      const normalized = baseUrl.replace(/\/$/, "");
      const path = resolveOpenAICompatibleApiType(this.provider, credentials) === "responses" ? "/responses" : "/chat/completions";
      return `${normalized}${path}`;
    }
    if (this.provider?.startsWith?.("anthropic-compatible-")) {
      const baseUrl = credentials?.providerSpecificData?.baseUrl || ANTHROPIC_COMPAT_BASE;
      const normalized = baseUrl.replace(/\/$/, "");
      return `${normalized}/messages`;
    }
    const baseUrls = this.getBaseUrls();
    return baseUrls[urlIndex] || baseUrls[0] || this.config.baseUrl;
  }

  buildHeaders(credentials, stream = true, url = "", model = "") {
    const headers = {
      "Content-Type": "application/json",
      ...this.config.headers
    };

    if (this.provider?.startsWith?.("anthropic-compatible-")) {
      // Anthropic-compatible providers use x-api-key header
      if (credentials.apiKey) {
        headers["x-api-key"] = credentials.apiKey;
      } else if (credentials.accessToken) {
        headers["Authorization"] = `Bearer ${credentials.accessToken}`;
      }
      if (!headers["anthropic-version"]) {
        headers["anthropic-version"] = ANTHROPIC_API_VERSION;
      }
      if (!headers["anthropic-beta"]) {
        headers["anthropic-beta"] = selectAnthropicBeta(model);
      }
    } else {
      // Standard Bearer token auth for other providers
      if (credentials.accessToken) {
        headers["Authorization"] = `Bearer ${credentials.accessToken}`;
      } else if (credentials.apiKey) {
        headers["Authorization"] = `Bearer ${credentials.apiKey}`;
      }
    }

    if (stream) {
      headers["Accept"] = "text/event-stream";
    }

    return headers;
  }

  // Override in subclass for provider-specific transformations
  transformRequest(model, body, stream, credentials) {
    return body;
  }

  shouldRetry(status, urlIndex) {
    return status === HTTP_STATUS.RATE_LIMITED && urlIndex + 1 < this.getFallbackCount();
  }

  // Override in subclass for provider-specific refresh
  async refreshCredentials(credentials, log, proxyOptions = null) {
    return null;
  }

  needsRefresh(credentials) {
    return shouldRefreshCredentials(this.provider, credentials);
  }

  parseError(response, bodyText) {
    return { status: response.status, message: bodyText || `HTTP ${response.status}` };
  }

  async execute({ model, body, stream, credentials, signal, log, proxyOptions = null, isCombo = false, directFetch = null, directFetchProxy = false }) {
    const fallbackCount = this.getFallbackCount();
    let lastError = null;
    let lastStatus = 0;
    const retryAttemptsByUrl = {};

    // Merge default retry config with provider-specific config
    const retryConfig = { ...DEFAULT_RETRY_CONFIG, ...this.config.retry };

    // Schedule retry (retryConfig[statusKey]). Returns true when caller should `urlIndex--; continue`
    // response (optional) lets a subclass hook compute a dynamic delay (e.g. antigravity Retry-After).
    //
    // Proxy-pool fast path: when this request goes through a proxy pool (noAuth
    // virtual connection carries connectionProxyPoolId / vercelRelayUrl), the
    // 5xx retry is redundant — chat.js already excludes the failed pool and
    // rotates to the next one (markAccountUnavailable → shouldFallback →
    // continue). Retrying the SAME pool up to 3× in-executor adds ~4-9s per
    // error before rotation can happen. For pool requests, surface 5xx to the
    // account loop immediately (attempts=0) so rotation kicks in ~1s.
    const throughProxyPool = !!(proxyOptions?.connectionProxyPoolId || proxyOptions?.vercelRelayUrl);
    const tryRetry = async (urlIndex, statusKey, reason, response = null) => {
      // isServerError5xx must be evaluated INSIDE tryRetry — statusKey is a
      // per-call param (response.status or network-error 502), not an outer
      // constant. (Fix from agy review: was computed outside, always false.)
      const isServerError5xx = typeof statusKey === "number" && statusKey >= 500 && statusKey < 600;
      const skipForPool = (throughProxyPool || isCombo) && isServerError5xx;
      const { attempts, delayMs } = resolveRetryEntry(skipForPool ? undefined : retryConfig[statusKey]);
      if (attempts <= 0 || retryAttemptsByUrl[urlIndex] >= attempts) return false;
      // Hook: subclass may derive delay from the response (headers/body). false → veto retry, null/undefined → use default delay.
      let waitMs = delayMs;
      if (response && this.computeRetryDelay) {
        const dynamic = await this.computeRetryDelay(response, retryAttemptsByUrl[urlIndex] + 1, delayMs);
        if (dynamic === false) return false; // hook vetoes retry (e.g. Retry-After too long)
        if (dynamic != null) waitMs = dynamic;
      }
      retryAttemptsByUrl[urlIndex]++;
      log?.debug?.("RETRY", `${reason} retry ${retryAttemptsByUrl[urlIndex]}/${attempts} after ${waitMs / 1000}s`);
      await new Promise(resolve => setTimeout(resolve, waitMs));
      return true;
    };

    for (let urlIndex = 0; urlIndex < fallbackCount; urlIndex++) {
      const url = this.buildUrl(model, stream, urlIndex, credentials);
      const transformedBody = this.transformRequest(model, body, stream, credentials);
      const headers = this.buildHeaders(credentials, stream, url, model);
      const toolNameMap = transformedBody?._toolNameMap || null;
      if (transformedBody?._toolNameMap) delete transformedBody._toolNameMap;

      if (!retryAttemptsByUrl[urlIndex]) retryAttemptsByUrl[urlIndex] = 0;

      // Abort if the upstream doesn't send RESPONSE HEADERS within the header
      // wait. This is a FIRST-BYTE deadline, not a connect timeout: the fetch
      // resolves when the headers arrive, and a provider that buffers its
      // whole answer (ollama: headers at 5.6 s idle, 8–14 s under 6-way
      // concurrency) would be aborted while healthy and reported as a
      // connect failure (2026-10-25).
      const connectCtrl = new AbortController();
      const timeoutPolicy = credentials?.requestTimeoutPolicy || getRequestTimeoutPolicy(body);
      // The standalone wait is the provider's own patience: its declared
      // timeoutMs, or FETCH_CONNECT_TIMEOUT_MS when it declares none.
      const defaultTimeout = this.config?.timeoutMs || FETCH_CONNECT_TIMEOUT_MS;
      // In a combo the per-member header wait is capped so one slow member
      // cannot stall the whole request. The cap applies to what the provider
      // gets STANDALONE — its declared timeoutMs, or FETCH_CONNECT_TIMEOUT_MS
      // when it declares none. It used to be a flat 10s AND it replaced the
      // 60s provider default with the request policy's 10s, so a member got a
      // sixth of its standalone patience: ollama declares no timeout, was
      // measured at 1.4–7.7s, and aborted at 10.2s with "502 fetch connect
      // timeout" while healthy (2026-10-25, 9-free).
      const comboMemberTimeout = Math.min(
        this.config?.timeoutMs || FETCH_CONNECT_TIMEOUT_MS,
        COMBO_CONNECT_TIMEOUT_CAP_MS,
      );
      // The request policy's header wait is the DEFAULT for a provider that
      // declares none (it may be RAISED by a long-context request). A provider
      // that DECLARES a timeout keeps it — the declared value is a ceiling
      // for the provider, not a floor to be grown. The combo path caps the
      // member's standalone wait.
      const timeoutMs = timeoutPolicy.longContext
        ? Math.max(defaultTimeout, timeoutPolicy.connectTimeoutMs)
        : (isCombo
          ? Math.min(comboMemberTimeout, timeoutPolicy.connectTimeoutMs)
          : (this.config?.timeoutMs || timeoutPolicy.connectTimeoutMs));
      const connectTimer = setTimeout(() => connectCtrl.abort(new Error("fetch connect timeout")), timeoutMs);
      const mergedSignal = signal ? AbortSignal.any([signal, connectCtrl.signal]) : connectCtrl.signal;

      try {
        const bodyStr = JSON.stringify(transformedBody);
        const fetchT0 = Date.now();
        dbg("FETCH", `${this.provider.toUpperCase()} → ${url} | body=${bodyStr.length}B | headerWait=${timeoutMs}ms`);
        const response = await proxyAwareFetch(url, {
          method: "POST",
          headers,
          body: bodyStr,
          signal: mergedSignal,
          // Protocol adapters that need their own transport (opencode's free-tier
          // TLS fingerprint) supply it here; proxyAwareFetch uses it on the
          // direct path and, with directFetchProxy, through HTTP proxies.
          ...(directFetch ? { directFetch, ...(directFetchProxy ? { directFetchProxy: true } : {}) } : {}),
        }, proxyOptions);
        clearTimeout(connectTimer);
        const ct = response.headers?.get?.("content-type") || "";
        const cl = response.headers?.get?.("content-length") || "?";
        dbg("FETCH", `${this.provider.toUpperCase()} ← ${response.status} | ttft=${Date.now() - fetchT0}ms | ct=${ct} | cl=${cl}`);

        if (await tryRetry(urlIndex, response.status, `status ${response.status}`, response)) { urlIndex--; continue; }

        if (this.shouldRetry(response.status, urlIndex)) {
          log?.debug?.("RETRY", `${response.status} on ${url}, trying fallback ${urlIndex + 1}`);
          lastStatus = response.status;
          continue;
        }

        return { response, url, headers, transformedBody, toolNameMap };
      } catch (error) {
        clearTimeout(connectTimer);
        const isConnectTimeout = connectCtrl.signal.aborted && !signal?.aborted;
        if (isConnectTimeout) {
          const timeoutError = new Error(`fetch connect timeout (${timeoutMs}ms)`);
          timeoutError.code = "UPSTREAM_TIMEOUT";
          timeoutError.status = HTTP_STATUS.GATEWAY_TIMEOUT;
          error = timeoutError;
        }
        lastError = error;
        dbg("FETCH", `${this.provider.toUpperCase()} ✖ ${error.name}: ${error.message}${isConnectTimeout ? " (connect timeout)" : ""}`);
        // The client going away is not a retryable network error. Next aborts the
        // request signal with ResponseAborted (not AbortError), so also trust the
        // signal itself (#517). A connect timeout is internal — convert it to a
        // retryable 504 timeout error instead of propagating AbortError.
        if (signal?.aborted || (isClientAbort(error, signal) && !isConnectTimeout)) throw error;

        // Map network/fetch exceptions to 502/504 retry config (skip in-executor retry when in combo for fast failover)
        const retryStatus = isConnectTimeout ? HTTP_STATUS.GATEWAY_TIMEOUT : HTTP_STATUS.BAD_GATEWAY;
        if (!isCombo && await tryRetry(urlIndex, retryStatus, `network "${error.message}"`)) { urlIndex--; continue; }

        if (urlIndex + 1 < fallbackCount) {
          log?.debug?.("RETRY", `Error on ${url}, trying fallback ${urlIndex + 1}`);
          continue;
        }
        throw error;
      }
    }

    throw lastError || new Error(`All ${fallbackCount} URLs failed with status ${lastStatus}`);
  }
}

export default BaseExecutor;
