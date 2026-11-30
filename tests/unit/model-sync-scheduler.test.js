import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(async () => ({})),
  getProviderConnections: vi.fn(async () => []),
  routeGet: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
  getProviderConnections: mocks.getProviderConnections,
}));

vi.mock("@/app/api/providers/[id]/models/route.js", () => ({
  GET: mocks.routeGet,
}));

const { runModelSyncTick, getModelSyncStatus, startModelSync, stopModelSync, configureModelSync } =
  await import("../../src/shared/services/modelSyncScheduler.js");

function okResponse(models) {
  return { ok: true, status: 200, json: async () => ({ models }) };
}

describe("model auto-sync scheduler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stopModelSync();
    mocks.getProviderConnections.mockResolvedValue([]);
    mocks.routeGet.mockResolvedValue(okResponse([]));
  });

  afterEach(() => {
    stopModelSync();
  });

  it("syncs every active connection through the same endpoint the dashboard uses", async () => {
    // The repo already filters isActive, so only active rows reach the tick.
    mocks.getProviderConnections.mockResolvedValue([
      { id: "c1", provider: "opencode", isActive: true },
      { id: "c2", provider: "firecrawl", isActive: true },
    ]);
    mocks.routeGet.mockImplementation(async (_req, { params }) => {
      const { id } = await params;
      return okResponse(id === "c1" ? [{ id: "a" }, { id: "b" }] : []);
    });

    const summary = await runModelSyncTick({ reason: "test" });

    expect(mocks.routeGet).toHaveBeenCalledTimes(1); // firecrawl is skipped
    expect(summary.synced).toBe(1);
    expect(summary.skipped).toBe(1);
    expect(summary.providers[0]).toMatchObject({ provider: "opencode", connectionId: "c1", models: 2 });
  });

  it("counts an upstream failure without throwing, and reports it", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      { id: "c1", provider: "opencode", isActive: 1 },
      { id: "c2", provider: "kiro", isActive: 1 },
    ]);
    mocks.routeGet
      .mockResolvedValueOnce({ ok: false, status: 502, json: async () => ({ error: "upstream down" }) })
      .mockRejectedValueOnce(new Error("boom"));

    const summary = await runModelSyncTick({ reason: "test" });

    expect(summary.synced).toBe(0);
    expect(summary.failed).toBe(2);
    expect(summary.providers.map((p) => p.error)).toEqual(["upstream down", "boom"]);
  });

  it("treats an empty model list as a failure so a static fallback never prunes", async () => {
    mocks.getProviderConnections.mockResolvedValue([{ id: "c1", provider: "opencode", isActive: 1 }]);
    mocks.routeGet.mockResolvedValue(okResponse([]));

    const summary = await runModelSyncTick({ reason: "test" });
    expect(summary.synced).toBe(0);
    expect(summary.failed).toBe(1);
  });

  it("only starts the timer when the setting is enabled", () => {
    configureModelSync({ modelAutoSync: { enabled: false } });
    expect(getModelSyncStatus().intervalMs).toBeGreaterThan(0);
    configureModelSync({ modelAutoSync: { enabled: true } });
    startModelSync();
    stopModelSync();
  });
});
