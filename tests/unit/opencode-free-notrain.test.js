import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  OPENCODE_GO_CATALOG_URL,
  OPENCODE_ZEN_CATALOG_URL,
  OPENCODE_FREE_NOTRAIN_CACHE_TTL_MS,
  parseOpenCodeGoFreeNoTrain,
  parseOpenCodeZenFreeNoTrain,
  mergeOpenCodeFreeNoTrainEntries,
  ensureOpenCodeFreeNoTrainFresh,
  getOpenCodeFreeNoTrainSnapshot,
  getFallbackOpenCodeFreeNoTrainModels,
  resetOpenCodeFreeNoTrainForTests,
} from "../../open-sse/services/opencodeFreeNoTrain.js";
import { resolveVirtualAutoCombo } from "../../open-sse/services/autoCombo/virtualFactory.js";
import { parseAutoSuffix } from "../../open-sse/services/autoCombo/suffixComposition.js";
import {
  getCapabilitiesForModel,
  __resetScopedDynamicCache,
} from "../../open-sse/providers/capabilities.js";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(async () => []),
  getSyncedModelsMap: vi.fn(async () => ({})),
  getAllModelDynamicCapabilities: vi.fn(async () => new Map()),
  getModelAliases: vi.fn(async () => ({})),
  getComboByName: vi.fn(async () => null),
  getProviderNodes: vi.fn(async () => []),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  getModelAliases: mocks.getModelAliases,
  getComboByName: mocks.getComboByName,
  getProviderNodes: mocks.getProviderNodes,
}));

vi.mock("@/lib/db", () => ({
  getSyncedModelsMap: mocks.getSyncedModelsMap,
  getAllModelDynamicCapabilities: mocks.getAllModelDynamicCapabilities,
}));

const { getComboModels } = await import("../../src/sse/services/model.js");

const SAMPLE_GO_CATALOG = {
  data: [
    {
      id: "hy4-flash",
      type: "chat",
      cost: { text: { input: { price: 0.07 }, output: { price: 0.281 } } },
      limit: { context: 1048576, output: 65536 },
      go: { training: false, zdr: true },
    },
    {
      id: "iceman-contributor-free",
      type: "chat",
      cost: { text: { input: { price: 0 }, output: { price: 0 } } },
      limit: { context: 262144, output: 131072 },
      go: { training: true, zdr: false },
    },
    {
      id: "beam-contributor",
      type: "chat",
      cost: { text: { input: { price: 0 }, output: { price: 0 } } },
      limit: { context: 1048576, output: 131072 },
      go: { training: true, zdr: false },
    },
    {
      id: "free-embed-model",
      type: "embedding",
      cost: { text: { input: { price: 0 }, output: { price: 0 } } },
      limit: { context: 32768, output: 0 },
      go: { training: false, zdr: true },
    },
  ],
};

const SAMPLE_ZEN_CATALOG = {
  data: [
    {
      id: "hy4-flash-free",
      type: "chat",
      modalities: { input: ["text", "image/png"], output: ["text"] },
      capabilities: { reasoning: { supported: true }, tools: { supported: true } },
      cost: { text: { input: { price: 0 }, output: { price: 0 } } },
      limit: { context: 1048576, output: 65536 },
    },
    {
      id: "deepseek-v4.1-flash-free",
      type: "chat",
      modalities: { input: ["text"], output: ["text"] },
      capabilities: { reasoning: { supported: true } },
      cost: { text: { input: { price: 0 }, output: { price: 0 } } },
      limit: { context: 200000, output: 32000 },
    },
    {
      id: "nemotron-3.5-super-vl-free",
      type: "chat",
      cost: { text: { input: { price: 0 }, output: { price: 0 } } },
      limit: { context: 1048576, output: 131072 },
    },
    {
      id: "seaglass-alpha-free",
      type: "chat",
      cost: { text: { input: { price: 0 }, output: { price: 0 } } },
      limit: { context: 1048576, output: 131072 },
    },
    {
      id: "jev-1.13-free",
      type: "decision",
      cost: { text: { input: { price: 0 }, output: { price: 0 } } },
      limit: { context: 64000, output: 0 },
    },
  ],
};

describe("OpenCode Go + Zen live zero-training free combo", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetOpenCodeFreeNoTrainForTests();
    __resetScopedDynamicCache();
    mocks.getProviderConnections.mockResolvedValue([]);
    mocks.getSyncedModelsMap.mockResolvedValue({});
  });

  afterEach(() => {
    resetOpenCodeFreeNoTrainForTests();
    __resetScopedDynamicCache();
  });

  it("parseOpenCodeGoFreeNoTrain excludes contributor/training/paid/non-chat models and picks future zero-train free chat models", () => {
    const withFutureFreeNoTrain = {
      data: [
        ...SAMPLE_GO_CATALOG.data,
        {
          id: "future-go-clean-free",
          type: "chat",
          modalities: { input: ["text", "image/webp"], output: ["text"] },
          capabilities: { reasoning: { supported: true }, tools: { supported: true } },
          cost: { text: { input: { price: 0 }, output: { price: 0 } } },
          limit: { context: 1048576, output: 131072 },
          go: { training: false, zdr: true },
        },
        // Fail closed when `go.training` is missing/undefined even at $0
        {
          id: "missing-training-flag-free",
          type: "chat",
          cost: { text: { input: { price: 0 }, output: { price: 0 } } },
          limit: { context: 200000, output: 32000 },
        },
      ],
    };

    const parsed = parseOpenCodeGoFreeNoTrain(withFutureFreeNoTrain);
    expect(parsed.map((e) => e.ref)).toEqual(["opencode-go/future-go-clean-free"]);
    expect(parsed[0]).toMatchObject({
      provider: "opencode-go",
      id: "future-go-clean-free",
      contextWindow: 1048576,
      maxOutput: 131072,
      vision: true,
      reasoning: true,
      tools: true,
    });
  });

  it("parseOpenCodeZenFreeNoTrain keeps verified ZDR free models, rejects feedback-collecting free models, and rejects allowlisted models if upstream flips training:true", () => {
    const parsed = parseOpenCodeZenFreeNoTrain(SAMPLE_ZEN_CATALOG);
    expect(parsed.map((e) => e.ref)).toEqual([
      "opencode/hy4-flash-free",
      "opencode/deepseek-v4.1-flash-free",
    ]);

    const flipped = parseOpenCodeZenFreeNoTrain({
      data: [
        {
          id: "hy4-flash-free",
          type: "chat",
          cost: { text: { input: { price: 0 }, output: { price: 0 } } },
          zen: { training: true },
        },
        {
          id: "new-zdr-free",
          type: "chat",
          cost: { text: { input: { price: 0 }, output: { price: 0 } } },
          privacy: { training: false },
          limit: { context: 512000, output: 64000 },
        },
      ],
    });
    expect(flipped.map((e) => e.ref)).toEqual(["opencode/new-zdr-free"]);
  });

  it("ensureOpenCodeFreeNoTrainFresh refreshes Go + Zen in parallel, honors 5-min TTL + inflight dedup, preserves snapshot on failure, and registers dynamic caps", async () => {
    let calls = 0;
    const fakeFetch = vi.fn(async (url) => {
      calls += 1;
      const body = url === OPENCODE_GO_CATALOG_URL
        ? {
            data: [
              ...SAMPLE_GO_CATALOG.data,
              {
                id: "future-go-zero-train-free",
                type: "chat",
                capabilities: { reasoning: { supported: true } },
                cost: { text: { input: { price: 0 }, output: { price: 0 } } },
                limit: { context: 1048576, output: 65536 },
                go: { training: false, zdr: true },
              },
            ],
          }
        : SAMPLE_ZEN_CATALOG;
      return { ok: true, json: async () => body };
    });

    const t0 = 1_700_000_000_000;
    const [r1, r2] = await Promise.all([
      ensureOpenCodeFreeNoTrainFresh({ fetchImpl: fakeFetch, now: t0 }),
      ensureOpenCodeFreeNoTrainFresh({ fetchImpl: fakeFetch, now: t0 }),
    ]);

    // 2 upstream endpoints called once across concurrent callers (inflight dedup)
    expect(calls).toBe(2);
    expect(r1).toEqual([
      "opencode-go/future-go-zero-train-free",
      "opencode/hy4-flash-free",
      "opencode/deepseek-v4.1-flash-free",
    ]);
    expect(r2).toEqual(r1);
    expect(getOpenCodeFreeNoTrainSnapshot()).toEqual(r1);
    expect(getCapabilitiesForModel("opencode-go", "future-go-zero-train-free")).toMatchObject({
      contextWindow: 1048576,
      maxOutput: 65536,
      reasoning: true,
    });
    expect(getCapabilitiesForModel("opencode", "hy4-flash-free")).toMatchObject({
      contextWindow: 1048576,
      maxOutput: 65536,
      vision: true,
      reasoning: true,
      tools: true,
    });

    // Inside TTL -> cached without refetching
    const r3 = await ensureOpenCodeFreeNoTrainFresh({ fetchImpl: fakeFetch, now: t0 + 60_000 });
    expect(calls).toBe(2);
    expect(r3).toEqual(r1);

    // After TTL -> if upstream transiently fails, preserves last good snapshot
    const failingFetch = vi.fn(async () => ({ ok: false }));
    const r4 = await ensureOpenCodeFreeNoTrainFresh({
      force: true,
      fetchImpl: failingFetch,
      now: t0 + OPENCODE_FREE_NOTRAIN_CACHE_TTL_MS + 1,
    });
    expect(r4).toEqual(r1);
    expect(getOpenCodeFreeNoTrainSnapshot()).toEqual(r1);
  });

  it("resolves auto/opencode-free-notrain and aliases with reset-aware strategy and filters opencode-go by active connection", async () => {
    expect(parseAutoSuffix("opencode-free-notrain")).toMatchObject({
      valid: true,
      tier: "free",
      noTrain: true,
    });
    expect(parseAutoSuffix("opencode-go-free")).toMatchObject({
      valid: true,
      tier: "free",
      noTrain: true,
    });

    // Offline cold cache -> verified static fallback list
    expect(getFallbackOpenCodeFreeNoTrainModels()).toEqual([
      "opencode/hy4-flash-free",
      "opencode/deepseek-v4.1-flash-free",
    ]);

    for (const name of ["auto/opencode-free-notrain", "auto/opencode-go-free", "auto/oc-free-notrain"]) {
      const resolved = resolveVirtualAutoCombo(name);
      expect(resolved).toMatchObject({
        name,
        strategy: "reset-aware",
        models: ["opencode/hy4-flash-free", "opencode/deepseek-v4.1-flash-free"],
      });
    }

    // Live refresh discovers a new free zero-training opencode-go model
    await ensureOpenCodeFreeNoTrainFresh({
      fetchImpl: async (url) => ({
        ok: true,
        json: async () =>
          url === OPENCODE_ZEN_CATALOG_URL
            ? SAMPLE_ZEN_CATALOG
            : {
                data: [
                  {
                    id: "go-new-clean-free",
                    type: "chat",
                    cost: { text: { input: { price: 0 }, output: { price: 0 } } },
                    limit: { context: 1048576, output: 65536 },
                    go: { training: false, zdr: true },
                  },
                ],
              },
      }),
    });

    // With only anthropic connected (no opencode-go connection), only noAuth Zen stays
    mocks.getProviderConnections.mockResolvedValue([
      { id: "conn-ant", provider: "anthropic", isActive: true, apiKey: "sk-ant" },
    ]);
    const withoutGo = await getComboModels("auto/opencode-free-notrain");
    expect(withoutGo).toEqual(["opencode/hy4-flash-free", "opencode/deepseek-v4.1-flash-free"]);

    // With active opencode-go connection + stale older 6h syncedModels map, live
    // snapshot still surfaces the newly discovered opencode-go model right away
    mocks.getProviderConnections.mockResolvedValue([
      { id: "conn-ocg", provider: "opencode-go", isActive: true, apiKey: "sk-ocg" },
    ]);
    mocks.getSyncedModelsMap.mockResolvedValue({
      "conn-ocg:deepseek-v4.1-flash": { status: "active" },
    });
    const withGo = await getComboModels("auto/opencode-free-notrain");
    expect(withGo).toEqual([
      "opencode-go/go-new-clean-free",
      "opencode/hy4-flash-free",
      "opencode/deepseek-v4.1-flash-free",
    ]);
  });

  it("mergeOpenCodeFreeNoTrainEntries deduplicates and sorts by largest context first", () => {
    const merged = mergeOpenCodeFreeNoTrainEntries(
      [{ ref: "opencode-go/a-200k", provider: "opencode-go", id: "a-200k", contextWindow: 200000 }],
      [
        { ref: "opencode/z-1m", provider: "opencode", id: "z-1m", contextWindow: 1048576 },
        { ref: "opencode/b-200k", provider: "opencode", id: "b-200k", contextWindow: 200000 },
      ]
    );
    expect(merged.map((m) => m.ref)).toEqual([
      "opencode/z-1m",
      "opencode-go/a-200k",
      "opencode/b-200k",
    ]);
  });
});
