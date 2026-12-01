import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The dashboard pages are prerendered, so a scheduler started from a page
// module never runs in a production build (OCSYNC-002 headed evidence:
// modelAutoSyncStatus.started stayed false while every page returned 200).
// Boot must start it from instrumentation register(), with no page request.
const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(async () => ({})),
  getProviderConnections: vi.fn(async () => []),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
  getProviderConnections: mocks.getProviderConnections,
}));

vi.mock("@/lib/consoleLogBuffer", () => ({ initConsoleLogCapture: () => {} }));

const runtime = (value) => {
  if (value === undefined) delete process.env.NEXT_RUNTIME;
  else process.env.NEXT_RUNTIME = value;
};
const phase = (value) => {
  if (value === undefined) delete process.env.NEXT_PHASE;
  else process.env.NEXT_PHASE = value;
};

let prevRuntime;
let prevPhase;
let logSpy;

beforeEach(async () => {
  vi.clearAllMocks();
  prevRuntime = process.env.NEXT_RUNTIME;
  prevPhase = process.env.NEXT_PHASE;
  const scheduler = await import("../../src/shared/services/modelSyncScheduler.js");
  scheduler.stopModelSync();
  mocks.getSettings.mockResolvedValue({});
  mocks.getProviderConnections.mockResolvedValue([]);
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  logSpy.mockRestore();
  runtime(prevRuntime);
  phase(prevPhase);
  const scheduler = await import("../../src/shared/services/modelSyncScheduler.js");
  scheduler.stopModelSync();
});

const startedCount = () =>
  logSpy.mock.calls.filter((args) => String(args[0]).includes("scheduler started")).length;

describe("AC1: server boot starts the model auto-sync scheduler", () => {
  it("AC1: register() on the nodejs runtime starts it with no page request and no settings row", async () => {
    // A settings row written before modelAutoSync existed has no such key; that
    // is the normal case for an existing install and must still start.
    mocks.getSettings.mockResolvedValue({ requireLogin: true });
    runtime("nodejs");
    phase(undefined);

    const { getModelSyncStatus } = await import("../../src/shared/services/modelSyncScheduler.js");
    const { register } = await import("../../src/instrumentation.js");
    expect(getModelSyncStatus().started).toBe(false);

    await register();

    expect(getModelSyncStatus().started).toBe(true);
    expect(mocks.getSettings).toHaveBeenCalled();
  });

  it("AC1: an explicit modelAutoSync.enabled=false keeps it off", async () => {
    mocks.getSettings.mockResolvedValue({ modelAutoSync: { enabled: false } });
    runtime("nodejs");
    phase(undefined);

    const { getModelSyncStatus } = await import("../../src/shared/services/modelSyncScheduler.js");
    const { register } = await import("../../src/instrumentation.js");
    await register();

    expect(getModelSyncStatus().started).toBe(false);
    expect(startedCount()).toBe(0);
  });

  it("AC1: starting twice is a no-op — one timer, not two", async () => {
    runtime("nodejs");
    phase(undefined);

    const { getModelSyncStatus } = await import("../../src/shared/services/modelSyncScheduler.js");
    const { register } = await import("../../src/instrumentation.js");
    await register();
    await register();

    expect(getModelSyncStatus().started).toBe(true);
    expect(startedCount()).toBe(1);
  });

  it("AC1: the build phase and non-nodejs runtimes do not start it", async () => {
    runtime("nodejs");
    phase("phase-production-build");

    const { getModelSyncStatus } = await import("../../src/shared/services/modelSyncScheduler.js");
    const { register } = await import("../../src/instrumentation.js");
    await register();
    expect(getModelSyncStatus().started).toBe(false);

    phase(undefined);
    runtime("edge");
    await register();
    expect(getModelSyncStatus().started).toBe(false);
  });

  it("AC4: boot starts the timer only — it syncs nothing and touches no provider", async () => {
    runtime("nodejs");
    phase(undefined);

    const { register } = await import("../../src/instrumentation.js");
    await register();

    // A container restart (watchtower, OOM revive) must not hit every upstream.
    expect(mocks.getProviderConnections).not.toHaveBeenCalled();
  });
});
