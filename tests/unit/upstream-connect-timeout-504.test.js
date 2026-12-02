import { describe, it, expect, beforeEach, vi } from "vitest";

const proxyMocks = vi.hoisted(() => ({
  proxyAwareFetch: vi.fn(),
}));

const chatMocks = vi.hoisted(() => ({
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: false })),
  handleChatCore: vi.fn(),
}));

describe("Upstream header timeout -> 504 & 499 never locks account", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it("BaseExecutor converts internal connectCtrl abort (while client signal is alive) into UPSTREAM_TIMEOUT (504)", async () => {
    vi.doMock("../../open-sse/utils/proxyFetch.js", () => ({
      proxyAwareFetch: proxyMocks.proxyAwareFetch,
    }));
    // Hang until the merged signal aborts with AbortError (simulating undici/wreq-js)
    proxyMocks.proxyAwareFetch.mockImplementation(
      (_url, { signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted", "AbortError"));
          });
        })
    );

    const { BaseExecutor } = await import("../../open-sse/executors/base.js");
    const exec = new BaseExecutor("opencode", {
      baseUrl: "https://opencode.ai/zen/v1/chat/completions",
      timeoutMs: 25,
    });
    const clientCtrl = new AbortController();

    let caught = null;
    try {
      await exec.execute({
        model: "seaglass-alpha-free",
        body: { model: "seaglass-alpha-free", messages: [] },
        stream: true,
        credentials: { apiKey: "public" },
        signal: clientCtrl.signal,
        isCombo: true,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeTruthy();
    expect(caught.code).toBe("UPSTREAM_TIMEOUT");
    expect(caught.status).toBe(504);
    expect(caught.name).not.toBe("AbortError");
    expect(caught.message).toMatch(/fetch connect timeout/i);
    expect(clientCtrl.signal.aborted).toBe(false);
  });

  it("chatCore maps UPSTREAM_TIMEOUT to HTTP 504 (not 499) when client signal is not aborted", async () => {
    const { isClientAbort } = await import("../../open-sse/utils/abort.js");
    const err = Object.assign(new Error("Upstream header timeout after 60000ms"), {
      code: "UPSTREAM_TIMEOUT",
      status: 504,
      name: "Error",
    });
    const clientCtrl = new AbortController();
    expect(isClientAbort(err, clientCtrl.signal)).toBe(false);
  });

  it("chat.js never calls markAccountUnavailable when handleChatCore returns status 499", async () => {
    vi.doMock("@/lib/localDb", () => ({
      getSettings: vi.fn(async () => ({ requireApiKey: false, rtkEnabled: false })),
      updateProviderConnection: vi.fn(async () => {}),
      getProviderConnections: vi.fn(async () => []),
    }));
    vi.doMock("../../src/sse/services/model.js", () => ({
      getModelInfo: vi.fn(async () => ({ provider: "opencode", model: "seaglass-alpha-free" })),
      getComboModels: vi.fn(async () => null),
      applyThinkingSuffixToMembers: (m) => m,
    }));
    vi.doMock("../../src/sse/services/auth.js", () => ({
      getProviderCredentials: vi.fn(async () => ({
        connectionId: "conn-oc",
        connectionName: "OpenCode",
        apiKey: "sk-oc",
        providerSpecificData: {},
      })),
      markAccountUnavailable: chatMocks.markAccountUnavailable,
      clearAccountError: vi.fn(async () => {}),
      extractApiKey: vi.fn(() => null),
      isValidApiKey: vi.fn(async () => true),
    }));
    vi.doMock("../../src/sse/services/tokenRefresh.js", () => ({
      updateProviderCredentials: vi.fn(async () => {}),
      checkAndRefreshToken: vi.fn(async (_p, c) => c),
    }));
    vi.doMock("../../src/sse/services/modelContext.js", () => ({
      ensureModelContextLoaded: vi.fn(async () => {}),
    }));
    vi.doMock("../../src/sse/services/providerQuota.js", () => ({
      clearProviderStrikes: vi.fn(),
      handleProviderQuotaError: vi.fn(async () => null),
      isQuotaTrackedProvider: vi.fn(() => false),
    }));
    vi.doMock("open-sse/handlers/chatCore.js", () => ({
      handleChatCore: chatMocks.handleChatCore,
    }));

    chatMocks.handleChatCore.mockResolvedValue({
      success: false,
      status: 499,
      error: "Request aborted",
      response: new Response(JSON.stringify({ error: { message: "Request aborted" } }), { status: 499 }),
    });

    const { handleChat } = await import("../../src/sse/handlers/chat.js");
    const res = await handleChat(new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "oc/seaglass-alpha-free", messages: [{ role: "user", content: "hi" }] }),
    }));

    expect(res.status).toBe(499);
    expect(chatMocks.markAccountUnavailable).not.toHaveBeenCalled();
  });
});
