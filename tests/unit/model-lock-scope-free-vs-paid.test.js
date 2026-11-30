import { describe, it, expect, vi, beforeEach } from "vitest";

// A 429 on a PAID model of a provider whose free ids live in a different quota
// bucket must not take the account offline. Live 2026-11-30:
//   [17:23:06] ocg/qwen3.8-max [429] GoUsageLimitError (monthly, 100%)
//   [17:25:17] ocg/hy4-flash-free -> "all 1 accounts locked for hy4-flash-free"
// hy4-flash-free then never reached upstream for ~28 minutes even though its
// own bucket (rolling, 0%) was empty and a direct call answered 200.
const connectionWrites = [];
const mockConnections = new Map();

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: vi.fn(async () => [...mockConnections.values()]),
  updateProviderConnection: vi.fn(async (id, patch) => {
    connectionWrites.push({ id, patch });
    const prev = mockConnections.get(id) || { id };
    mockConnections.set(id, { ...prev, ...patch });
    return mockConnections.get(id);
  }),
  getSettings: vi.fn(async () => ({})),
}));
vi.mock("@/lib/db/repos/proxyPoolsRepo", () => ({
  getProxyPools: vi.fn(async () => []),
  getProxyPoolById: vi.fn(async () => null),
  updateProxyPool: vi.fn(async () => null),
}));
vi.mock("open-sse/services/quotaSnapshot.js", () => ({
  partitionByQuotaHealth: vi.fn((conns) => ({ healthy: conns })),
  QUOTA_AVOID_THRESHOLD_PCT: 0.9,
  QUOTA_SNAPSHOT_MAX_AGE_MS: 60_000,
}));
vi.mock("open-sse/services/accountScoring.js", () => ({
  pickByScore: vi.fn((pool) => ({ connection: pool[0], breakdown: { reason: "mock" } })),
}));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));
vi.mock("../../src/sse/utils/logger.js", () => ({
  info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn(),
}));

const { markAccountUnavailable } = await import("../../src/sse/services/auth.js");
const { MODEL_LOCK_ALL } = await import("../../open-sse/services/accountFallback.js");

const CONN = "ocg-conn";

function seedConnection() {
  mockConnections.set(CONN, { id: CONN, provider: "opencode-go", isActive: true, name: "OpenCode Go" });
}

const GO_MONTHLY_429 =
  '{"type":"error","error":{"type":"GoUsageLimitError","message":"OpenCode Go usage limit reached (monthly, resets in 4d 2h)."},"metadata":{"limitName":"monthly"}}';

describe("opencode-go paid 429 must not lock the account (free models share it)", () => {
  beforeEach(() => {
    connectionWrites.length = 0;
    mockConnections.clear();
  });

  it("locks only the paid model, not modelLock___all", async () => {
    seedConnection();

    await markAccountUnavailable(CONN, 429, GO_MONTHLY_429, "opencode-go", "qwen3.8-max");

    const patch = connectionWrites.at(-1)?.patch || {};
    expect(patch[MODEL_LOCK_ALL]).toBeUndefined();
    expect(patch.rateLimitedUntil).toBeUndefined();
    expect(patch.unavailableUntil).toBeUndefined();
    // The failing model itself still gets parked so the combo skips it.
    expect(patch["modelLock_qwen3.8-max"]).toBeTruthy();
  });

  it("still treats a true account-level failure (402) as account-wide", async () => {
    seedConnection();

    await markAccountUnavailable(CONN, 402, "Insufficient credits", "opencode-go", "qwen3.8-max");

    const patch = connectionWrites.at(-1)?.patch || {};
    expect(patch[MODEL_LOCK_ALL]).toBeTruthy();
  });

  it("keeps the existing per-model behaviour for an opencode free-tier wall", async () => {
    mockConnections.set(CONN, { id: CONN, provider: "opencode", isActive: true });
    await markAccountUnavailable(
      CONN, 429,
      '{"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage limit reached."}}',
      "opencode", "flint-40b-free",
    );

    const patch = connectionWrites.at(-1)?.patch || {};
    expect(patch[MODEL_LOCK_ALL]).toBeUndefined();
    expect(patch["modelLock_flint-40b-free"]).toBeTruthy();
  });
});
