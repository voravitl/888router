import { describe, it, expect, beforeEach, vi } from "vitest";

// END-TO-END guard for the live bug: 429 opencode-free via the noAuth pool
// path — strikes recorded under the connectionId chat actually used, then the
// pool picker must skip it (it did not: 7 429s in 13s, every 3rd one
// recording but never blocking).

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(async () => []),
  getSettings: vi.fn(async () => ({ providerStrategies: {} })),
  updateProviderConnection: vi.fn(async () => {}),
  getProxyPools: vi.fn(async () => [
    { id: "pool-a", isActive: true, testStatus: "active", name: "Direct Connection" },
  ]),
  updateProxyPool: vi.fn(async () => {}),
  getProxyPoolById: vi.fn(async () => null),
  resolveConnectionProxyConfig: vi.fn(async (d) => ({
    connectionProxyEnabled: false,
    connectionProxyUrl: "http://relay-a:8080",
    connectionNoProxy: "",
    vercelRelayUrl: "",
    strictProxy: false,
  })),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  getSettings: mocks.getSettings,
  updateProviderConnection: mocks.updateProviderConnection,
}));
vi.mock("@/lib/db/repos/proxyPoolsRepo", () => ({
  getProxyPools: mocks.getProxyPools,
  updateProxyPool: mocks.updateProxyPool,
  getProxyPoolById: mocks.getProxyPoolById,
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
}));

const { getProviderCredentials, markAccountUnavailable } = await import("../../src/sse/services/auth.js");
const { handleProviderQuotaError, __resetProviderQuotaCache } =
  await import("../../src/sse/services/providerQuota.js");

const MODEL = "muse-spark-1.3-contributor-free";

describe("noAuth pool picker honors the strike breaker", () => {
  beforeEach(() => {
    __resetProviderQuotaCache();
    vi.clearAllMocks();
    mocks.getSettings.mockResolvedValue({ providerStrategies: {}, fallbackStrategy: "fill-first" });
  });

  it("a pool whose bare-noauth strikes reached threshold is skipped by the picker", async () => {
    // The picker picks pool-a and mint connectionId "noauth:pool-a"? No: the
    // auto-rotate path mints `noauth:<poolId>`; the legacy direct path mints
    // bare `noauth`. Both must be consulted. Record 3 strikes as the chat
    // handler would (bare "noauth", the Direct Connection shape), then ask the
    // picker — pool-a must be skipped because that connection+model pair is
    // blocked, and the result must report allRateLimited with a real retryAfter.
    await handleProviderQuotaError("opencode", "noauth", 429, MODEL, "public", {});
    await handleProviderQuotaError("opencode", "noauth", 429, MODEL, "public", {});
    const block = await handleProviderQuotaError("opencode", "noauth", 429, MODEL, "public", {});
    expect(block).not.toBeNull();

    const creds = await getProviderCredentials("opencode", null, MODEL);
    expect(creds?.allRateLimited).toBe(true);
    expect(creds?.retryAfter).toBe(new Date(block).toISOString());
  });

  it("the PINNED-pool strategy (bare noauth) reports allRateLimited instead of minting again", async () => {
    // The live 429-storm shape: providerStrategies pins opencode to pool-a,
    // auth.js mints bare `noauth` on EVERY call with no rotation, and (before
    // this PR) never consulted the breaker — 7 429s in 13s, every 3rd one
    // recording but nothing blocking.
    mocks.getSettings.mockResolvedValue({
      providerStrategies: { opencode: { proxyPoolId: "pool-a" } },
      fallbackStrategy: "fill-first",
    });

    await handleProviderQuotaError("opencode", "noauth", 429, MODEL, "public", {});
    await handleProviderQuotaError("opencode", "noauth", 429, MODEL, "public", {});
    await handleProviderQuotaError("opencode", "noauth", 429, MODEL, "public", {});

    const creds = await getProviderCredentials("opencode", null, MODEL);
    expect(creds?.allRateLimited).toBe(true);
    expect(creds?.retryAfter).toBeTruthy();
    // The break must be the 5m strike-only window, not the generic 5s park.
    expect(new Date(creds.retryAfter).getTime() - Date.now()).toBeGreaterThan(4 * 60_000);
  });

  it("blocks direct noauth when proxyPools is empty after 3x 429 strikes (exclude empty)", async () => {
    mocks.getProxyPools.mockResolvedValueOnce([]);

    await handleProviderQuotaError("opencode", "noauth", 429, MODEL, "public", {});
    await handleProviderQuotaError("opencode", "noauth", 429, MODEL, "public", {});
    const block = await handleProviderQuotaError("opencode", "noauth", 429, MODEL, "public", {});
    expect(block).not.toBeNull();

    const creds = await getProviderCredentials("opencode", null, MODEL);
    expect(creds?.allRateLimited).toBe(true);
    expect(creds?.lastErrorCode).toBe(429);
    expect(creds?.retryAfter).toBe(new Date(block).toISOString());
    expect(new Date(creds.retryAfter).getTime() - Date.now()).toBeGreaterThan(4 * 60_000);

    // Sibling model on direct noauth stays usable.
    mocks.getProxyPools.mockResolvedValueOnce([]);
    const sibling = await getProviderCredentials("opencode", null, "space-bunny-free");
    expect(sibling?.connectionId).toBe("noauth");
    expect(sibling?.allRateLimited).toBeUndefined();
  });

  it("returns allRateLimited when proxyPools is empty and excludeSet is non-empty (e.g. BYOK excluded)", async () => {
    mocks.getProxyPools.mockResolvedValueOnce([]);

    await handleProviderQuotaError("opencode", "noauth", 429, MODEL, "public", {});
    await handleProviderQuotaError("opencode", "noauth", 429, MODEL, "public", {});
    const block = await handleProviderQuotaError("opencode", "noauth", 429, MODEL, "public", {});

    const creds = await getProviderCredentials("opencode", new Set(["conn-byok-1"]), MODEL);
    expect(creds?.allRateLimited).toBe(true);
    expect(creds?.lastErrorCode).toBe(429);
    expect(creds?.retryAfter).toBe(new Date(block).toISOString());
  });

  it("blocks __direct__ strategy when bare noauth is strike-blocked", async () => {
    mocks.getSettings.mockResolvedValue({
      providerStrategies: { opencode: { proxyPoolId: "__direct__" } },
      fallbackStrategy: "fill-first",
    });

    await handleProviderQuotaError("opencode", "noauth", 429, MODEL, "public", {});
    await handleProviderQuotaError("opencode", "noauth", 429, MODEL, "public", {});
    const block = await handleProviderQuotaError("opencode", "noauth", 429, MODEL, "public", {});

    const creds = await getProviderCredentials("opencode", null, MODEL);
    expect(creds?.allRateLimited).toBe(true);
    expect(creds?.lastErrorCode).toBe(429);
    expect(creds?.retryAfter).toBe(new Date(block).toISOString());
  });

  it("FreeUsageLimitError without Retry-After parks pool for 60s rule parkMs, while explicit Retry-After still wins when longer", async () => {
    const pool = { id: "pool-a", isActive: true, testStatus: "active" };
    mocks.getProxyPoolById.mockResolvedValue(pool);

    const beforeNoHeader = Date.now();
    await markAccountUnavailable(
      "noauth:pool-a",
      429,
      '{"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage limit reached."}}',
      "opencode",
      MODEL,
    );
    expect(mocks.updateProxyPool).toHaveBeenCalledTimes(1);
    const noHeaderUntil = new Date(mocks.updateProxyPool.mock.calls[0][1].providerParks.opencode.models[MODEL].until).getTime();
    expect(noHeaderUntil - beforeNoHeader).toBeGreaterThanOrEqual(55_000);

    mocks.updateProxyPool.mockClear();
    const resetsAtMs = Date.now() + 10 * 60_000;
    const beforeWithHeader = Date.now();
    await markAccountUnavailable(
      "noauth:pool-a",
      429,
      '{"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage limit reached."}}',
      "opencode",
      MODEL,
      resetsAtMs,
    );
    expect(mocks.updateProxyPool).toHaveBeenCalledTimes(1);
    expect(new Date(mocks.updateProxyPool.mock.calls[0][1].providerParks.opencode.models[MODEL].until).getTime() - beforeWithHeader).toBeGreaterThanOrEqual(9 * 60_000);
  });

  it("strike-only providers trip STRIKE_429 CACHE_BLOCK 5m even when 3 strikes are spaced 70s apart", async () => {
    let fakeNow = 1_700_000_000_000;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      expect(await handleProviderQuotaError("opencode", "noauth", 429, MODEL, "public", {})).toBeNull();
      fakeNow += 70_000; // 70s gap (> old 60s window, <= new 5m window)
      expect(await handleProviderQuotaError("opencode", "noauth", 429, MODEL, "public", {})).toBeNull();
      fakeNow += 70_000; // 140s from strike 1
      const blockedUntil = await handleProviderQuotaError("opencode", "noauth", 429, MODEL, "public", {});
      expect(blockedUntil).toBeGreaterThan(fakeNow);
    } finally {
      spy.mockRestore();
    }
  });
});
