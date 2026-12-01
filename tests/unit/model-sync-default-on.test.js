import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

// The live settings row carries no `modelAutoSync` key, so an opt-in-only
// default left the catalogue scheduler off forever and provider pages were the
// only thing that ever refreshed it. Absent means on; only an explicit
// `enabled === false` turns it off.
const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(async () => ({})),
  getProviderConnections: vi.fn(async () => []),
  routeGet: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
  getProviderConnections: mocks.getProviderConnections,
  updateSettings: vi.fn(async () => ({})),
  getApiKeys: vi.fn(async () => []),
  cleanupProviderConnections: vi.fn(async () => {}),
}));

vi.mock("@/app/api/providers/[id]/models/route.js", () => ({
  GET: mocks.routeGet,
}));

const { configureModelSync, isModelSyncEnabled, startModelSync, stopModelSync, getModelSyncStatus } =
  await import("../../src/shared/services/modelSyncScheduler.js");

describe("model auto-sync default is on", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stopModelSync();
  });

  afterEach(() => {
    stopModelSync();
  });

  it("AC1: an absent modelAutoSync setting counts as enabled", () => {
    expect(isModelSyncEnabled({})).toBe(true);
    expect(isModelSyncEnabled({ modelAutoSync: undefined })).toBe(true);
    expect(isModelSyncEnabled(null)).toBe(true);
  });

  it("AC1: an explicit enabled === false keeps the scheduler off", () => {
    expect(isModelSyncEnabled({ modelAutoSync: { enabled: false } })).toBe(false);
  });

  it("AC1: configureModelSync starts the timer when the setting is absent", () => {
    configureModelSync({});
    // The interval id is internal; a started scheduler reports its cadence.
    expect(getModelSyncStatus().intervalMs).toBeGreaterThan(0);
    expect(getModelSyncStatus().started).toBe(true);
    stopModelSync();
    expect(getModelSyncStatus().started).toBe(false);
  });

  it("AC1: configureModelSync stops the timer on explicit false", () => {
    startModelSync();
    configureModelSync({ modelAutoSync: { enabled: false } });
    expect(getModelSyncStatus().started).toBe(false);
  });

  it("AC1: the boot predicate starts the scheduler when settings carry no modelAutoSync key", async () => {
    const { isModelAutoSyncEnabled } = await import("../../src/shared/services/initializeApp.js");
    // The live settings row has no modelAutoSync key at all.
    expect(isModelAutoSyncEnabled({})).toBe(true);
    expect(isModelAutoSyncEnabled({ modelAutoSync: { enabled: true } })).toBe(true);
    expect(isModelAutoSyncEnabled({ modelAutoSync: { enabled: false } })).toBe(false);
  });
});
