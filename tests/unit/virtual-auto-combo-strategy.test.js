import { describe, it, expect, beforeEach, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  getComboModels: vi.fn(),
  getModelInfo: vi.fn(),
  handleComboChat: vi.fn(),
}));

describe("chat.js virtual auto-combo strategy propagation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  async function loadHandler() {
    vi.doMock("@/lib/localDb", () => ({
      getSettings: mocks.getSettings,
      updateProviderConnection: vi.fn(async () => {}),
      getProviderConnections: vi.fn(async () => []),
    }));
    vi.doMock("../../src/sse/services/model.js", () => ({
      getModelInfo: mocks.getModelInfo,
      getComboModels: mocks.getComboModels,
      applyThinkingSuffixToMembers: (m) => m,
    }));
    vi.doMock("../../src/sse/services/auth.js", () => ({
      getProviderCredentials: vi.fn(async () => null),
      markAccountUnavailable: vi.fn(async () => ({ shouldFallback: false })),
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
    vi.doMock("open-sse/services/combo.js", async (importOriginal) => {
      const actual = await importOriginal();
      return {
        ...actual,
        handleComboChat: mocks.handleComboChat,
      };
    });
    return await import("../../src/sse/handlers/chat.js");
  }

  it("uses reset-aware for auto/best-free-1m and auto/opencode-free-notrain instead of fallback, while honoring per-combo user override", async () => {
    mocks.getComboModels.mockResolvedValue(["opencode/hy4-flash-free", "opencode/deepseek-v4.1-flash-free"]);
    mocks.getModelInfo.mockResolvedValue({ provider: null, model: "auto/best-free-1m" });
    mocks.handleComboChat.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    const { handleChat } = await loadHandler();

    mocks.getSettings.mockResolvedValue({ requireApiKey: false, comboStrategy: "fallback" });
    await handleChat(new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "auto/best-free-1m", messages: [{ role: "user", content: "hi" }] }),
    }));
    expect(mocks.handleComboChat).toHaveBeenCalledTimes(1);
    expect(mocks.handleComboChat.mock.calls[0][0].comboStrategy).toBe("reset-aware");

    await handleChat(new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "auto/opencode-free-notrain", messages: [{ role: "user", content: "hi" }] }),
    }));
    expect(mocks.handleComboChat).toHaveBeenCalledTimes(2);
    expect(mocks.handleComboChat.mock.calls[1][0].comboStrategy).toBe("reset-aware");

    // User explicit per-combo override wins over virtual default
    mocks.getSettings.mockResolvedValue({
      requireApiKey: false,
      comboStrategy: "fallback",
      comboStrategies: { "auto/opencode-free-notrain": { fallbackStrategy: "round-robin" } },
    });
    await handleChat(new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "auto/opencode-free-notrain", messages: [{ role: "user", content: "hi" }] }),
    }));
    expect(mocks.handleComboChat).toHaveBeenCalledTimes(3);
    expect(mocks.handleComboChat.mock.calls[2][0].comboStrategy).toBe("round-robin");
  });
});
