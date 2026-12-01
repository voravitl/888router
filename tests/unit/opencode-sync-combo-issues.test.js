import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A combo member that the synced provider's live catalogue does not serve is
// reported, never deleted: the owner decides what to do with it. The report is
// read-only — combos, aliases and syncedModels must be exactly as they were.
const tmpRoots = [];

const mocks = vi.hoisted(() => ({
  getProviderConnectionById: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock("@/models", () => ({
  getProviderConnectionById: mocks.getProviderConnectionById,
  getProviderConnections: vi.fn(async () => []),
}));

vi.stubGlobal("fetch", mocks.fetch);

const jsonResponse = (body) => ({ ok: true, status: 200, json: async () => body });

const GO_FIXTURE = {
  object: "list",
  data: [
    { id: "hy4-flash", object: "model" },
    { id: "glm-5.3-flash", object: "model" },
    { id: "kimi-k3", object: "model" },
  ],
};

async function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "888-combo-issues-"));
  tmpRoots.push(dir);
  process.env.DATA_DIR = dir;
  const { initDb } = await import("../../src/lib/db/index.js");
  await initDb();
  const adapter = await import("../../src/lib/db/driver.js").then((m) => m.getAdapter());
  // The adapter is a process singleton, so the first test's file is reused.
  adapter.run(`DELETE FROM combos`);
  adapter.run(`DELETE FROM kv WHERE scope IN ('modelAliases','syncedModels','customModels')`);
  return adapter;
}

function putCombo(db, { id, name, models }) {
  db.run(`INSERT INTO combos(id, name, kind, models, createdAt, updatedAt) VALUES(?,?,?,?,?,?)`, [
    id,
    name,
    "llm",
    JSON.stringify(models),
    "2026-01-01T00:00:00Z",
    "2026-01-01T00:00:00Z",
  ]);
}

function putConnection(db, { id, provider }) {
  db.run(
    `INSERT INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
    [id, provider, "apikey", provider, null, 1, 1, "{}", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"]
  );
}

beforeEach(() => {
  delete process.env.DATA_DIR;
  vi.clearAllMocks();
});

afterEach(() => {
  delete process.env.DATA_DIR;
  for (const dir of tmpRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("findComboIssues — read-only combo member report", () => {
  it("AC2: reports one entry per combo member the live catalogue does not serve", async () => {
    const db = await freshDb();
    putCombo(db, { id: "c1", name: "9-ocg-free", models: ["ocg/hy4-flash-free", "ocg/glm-5.3-flash"] });
    putCombo(db, { id: "c2", name: "other", models: ["openrouter/glm-5.3-flash"] });

    const { findComboIssues } = await import("../../src/lib/db/repos/comboIssuesRepo.js");
    const issues = await findComboIssues({
      provider: "opencode-go",
      providerAliases: ["opencode-go", "ocg"],
      liveIds: ["hy4-flash", "glm-5.3-flash", "kimi-k3"],
      otherCatalogIds: { oc: ["hy4-flash-free", "big-pickle"] },
    });

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ combo: "9-ocg-free", member: "ocg/hy4-flash-free" });
    expect(typeof issues[0].reason).toBe("string");
    expect(issues[0].reason.length).toBeGreaterThan(0);
  });

  it("AC2: a member the live catalogue serves is not reported", async () => {
    const db = await freshDb();
    putCombo(db, { id: "c1", name: "9-ocg-free", models: ["ocg/glm-5.3-flash", "ocg/kimi-k3"] });

    const { findComboIssues } = await import("../../src/lib/db/repos/comboIssuesRepo.js");
    const issues = await findComboIssues({
      provider: "opencode-go",
      providerAliases: ["opencode-go", "ocg"],
      liveIds: ["glm-5.3-flash", "kimi-k3"],
      otherCatalogIds: {},
    });

    expect(issues).toEqual([]);
  });

  it("AC3: suggests the other OpenCode catalogue's exact id when it served it last sync", async () => {
    const db = await freshDb();
    putCombo(db, { id: "c1", name: "9-ocg-free", models: ["ocg/hy4-flash-free"] });

    const { findComboIssues } = await import("../../src/lib/db/repos/comboIssuesRepo.js");
    const issues = await findComboIssues({
      provider: "opencode-go",
      providerAliases: ["opencode-go", "ocg"],
      liveIds: ["hy4-flash"],
      otherCatalogIds: { oc: ["hy4-flash-free"] },
    });

    expect(issues[0].suggestion).toBe("oc/hy4-flash-free");
  });

  it("AC3: falls back to the local catalogue's spelling only when it lists that id, else null", async () => {
    const db = await freshDb();
    putCombo(db, {
      id: "c1",
      name: "mixed",
      models: ["ocg/hy4-flash-free", "ocg/kimi-k3-free", "ocg/never-existed-free"],
    });

    const { findComboIssues } = await import("../../src/lib/db/repos/comboIssuesRepo.js");
    const issues = await findComboIssues({
      provider: "opencode-go",
      providerAliases: ["opencode-go", "ocg"],
      liveIds: ["hy4-flash", "kimi-k3"],
      otherCatalogIds: { oc: ["big-pickle"] },
    });

    const byMember = Object.fromEntries(issues.map((i) => [i.member, i.suggestion]));
    expect(byMember["ocg/hy4-flash-free"]).toBe("ocg/hy4-flash");
    expect(byMember["ocg/kimi-k3-free"]).toBe("ocg/kimi-k3");
    expect(byMember["ocg/never-existed-free"]).toBeNull();
  });

  it("AC4: an empty live list produces no issues", async () => {
    const db = await freshDb();
    putCombo(db, { id: "c1", name: "9-ocg-free", models: ["ocg/hy4-flash-free"] });

    const { findComboIssues } = await import("../../src/lib/db/repos/comboIssuesRepo.js");
    const issues = await findComboIssues({
      provider: "opencode-go",
      providerAliases: ["opencode-go", "ocg"],
      liveIds: [],
      otherCatalogIds: { oc: ["hy4-flash-free"] },
    });

    expect(issues).toEqual([]);
  });

  it("AC5: computing issues changes no combo, alias or syncedModels row", async () => {
    const db = await freshDb();
    putCombo(db, { id: "c1", name: "9-ocg-free", models: ["ocg/hy4-flash-free", "ocg/kimi-k3"] });
    db.run(`INSERT INTO kv(scope, key, value) VALUES('modelAliases', 'flash', 'ocg/hy4-flash-free')`);
    db.run(
      `INSERT INTO kv(scope, key, value) VALUES('syncedModels', 'conn-go:hy4-flash-free', '{"status":"active"}')`
    );

    const snapshot = () => ({
      combos: db.all(`SELECT * FROM combos ORDER BY id`),
      aliases: db.all(`SELECT * FROM kv WHERE scope = 'modelAliases' ORDER BY key`),
      synced: db.all(`SELECT * FROM kv WHERE scope = 'syncedModels' ORDER BY key`),
    });
    const before = snapshot();

    const { findComboIssues } = await import("../../src/lib/db/repos/comboIssuesRepo.js");
    const issues = await findComboIssues({
      provider: "opencode-go",
      providerAliases: ["opencode-go", "ocg"],
      liveIds: ["kimi-k3"],
      otherCatalogIds: { oc: ["hy4-flash-free"] },
    });
    expect(issues).toHaveLength(1);

    expect(snapshot()).toEqual(before);
  });
});

describe("models route — comboIssues after a live opencode-go sync", () => {
  it("AC2: returns comboIssues for a combo member the Go catalogue dropped", async () => {
    const db = await freshDb();
    putCombo(db, { id: "c1", name: "9-ocg-free", models: ["ocg/hy4-flash-free", "ocg/kimi-k3"] });
    // The Zen catalogue (the opposite one) is a real connection and served
    // hy4-flash-free last sync — that is what makes the suggestion honest.
    putConnection(db, { id: "conn-zen", provider: "opencode" });
    db.run(`INSERT INTO kv(scope, key, value) VALUES('syncedModels', 'conn-zen:hy4-flash-free', '{"status":"active"}')`);

    mocks.getProviderConnectionById.mockResolvedValue({
      id: "conn-go",
      provider: "opencode-go",
      apiKey: "oc_sk_test_go",
      isActive: true,
    });
    mocks.fetch.mockImplementation(async (url) => {
      if (String(url).startsWith("https://opencode.ai/zen/go/v1/models")) return jsonResponse(GO_FIXTURE);
      if (String(url).includes("models.dev/api.json")) return jsonResponse({});
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const { GET } = await import("../../src/app/api/providers/[id]/models/route.js");
    const res = await GET(new Request("http://localhost/api/providers/conn-go/models"), {
      params: Promise.resolve({ id: "conn-go" }),
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.comboIssues).toEqual([
      {
        combo: "9-ocg-free",
        member: "ocg/hy4-flash-free",
        reason: expect.any(String),
        suggestion: "oc/hy4-flash-free",
      },
    ]);
  });

  it("AC4: an empty upstream list yields no comboIssues and no false alarm", async () => {    const db = await freshDb();
    putCombo(db, { id: "c1", name: "9-ocg-free", models: ["ocg/hy4-flash-free"] });

    mocks.getProviderConnectionById.mockResolvedValue({
      id: "conn-go",
      provider: "opencode-go",
      apiKey: "oc_sk_test_go",
      isActive: true,
    });
    mocks.fetch.mockImplementation(async (url) => {
      if (String(url).startsWith("https://opencode.ai/zen/go/v1/models")) {
        return jsonResponse({ object: "list", data: [] });
      }
      if (String(url).includes("models.dev/api.json")) return jsonResponse({});
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const { GET } = await import("../../src/app/api/providers/[id]/models/route.js");
    const res = await GET(new Request("http://localhost/api/providers/conn-go/models"), {
      params: Promise.resolve({ id: "conn-go" }),
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.comboIssues ?? []).toEqual([]);
  });

  it("AC2: the free-tier filter on the Zen listing does not hide a served paid id", async () => {
    const db = await freshDb();
    // The dashboard filter drops non-free Zen ids, but the catalogue still
    // serves this one — a combo member written with it is NOT an issue.
    putCombo(db, { id: "c1", name: "zen-paid", models: ["oc/glm-5.3"] });

    mocks.getProviderConnectionById.mockResolvedValue({
      id: "conn-zen",
      provider: "opencode",
      isActive: true,
    });
    mocks.fetch.mockImplementation(async (url) => {
      if (String(url).startsWith("https://opencode.ai/zen/v1/models")) {
        return jsonResponse({
          object: "list",
          data: [{ id: "glm-5.3", object: "model" }, { id: "big-pickle", object: "model" }],
        });
      }
      if (String(url).includes("models.dev/api.json")) return jsonResponse({});
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const { GET } = await import("../../src/app/api/providers/[id]/models/route.js");
    const res = await GET(new Request("http://localhost/api/providers/conn-zen/models"), {
      params: Promise.resolve({ id: "conn-zen" }),
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.comboIssues).toEqual([]);
  });
});
