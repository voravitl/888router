import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// A successful sync lets us prune ids this connection PREVIOUSLY served and no
// longer does. "Absent from the live list" alone is NOT evidence a model died:
// upstream spelling differs from the stored form (ollama answers
// `glm-5.3:cloud` for `ollama/glm-5.3`), and comparing against the whole live
// list deleted 492 healthy aliases in v0.15.280.
const tmpRoots = [];

async function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "888-prune-"));
  tmpRoots.push(dir);
  process.env.DATA_DIR = dir;
  const { initDb } = await import("../../src/lib/db/index.js");
  const { getAdapter } = await import("../../src/lib/db/driver.js");
  await initDb();
  return await getAdapter();
}

beforeEach(() => {
  delete process.env.DATA_DIR;
});

afterEach(() => {
  delete process.env.DATA_DIR;
  for (const dir of tmpRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("pruneRetiredModels", () => {
  it("removes aliases, custom rows, combo members and ghost rows for ids reconcile marked stale", async () => {
    const db = await freshDb();
    const { pruneRetiredModels } = await import("../../src/lib/db/repos/pruneRetiredModelsRepo.js");

    const put = (scope, key, value) =>
      db.run(`INSERT INTO kv(scope, key, value) VALUES(?, ?, ?)`, [scope, key, JSON.stringify(value)]);

    put("modelAliases", "oc-longcat-2.5-free", "oc/longcat-2.5-free");
    put("modelAliases", "flint", "oc/flint-40b-free");
    put("modelAliases", "or-longcat", "openrouter/meituan/longcat-2.5-free");
    put("customModels", "oc|longcat-2.5-free|llm", { providerAlias: "oc", id: "longcat-2.5-free" });
    put("customModels", "oc|flint-40b-free|llm", { providerAlias: "oc", id: "flint-40b-free" });
    put("syncedModels", "conn-oc:longcat-2.5-free", { status: "stale" });
    put("syncedModels", "conn-oc:flint-40b-free", { status: "active" });
    put("syncedModels", "conn-other:longcat-2.5-free", { status: "active" });
    db.run(`INSERT INTO combos(id, name, kind, models, createdAt, updatedAt) VALUES(?,?,?,?,?,?)`, [
      "c1", "9-free", "llm",
      JSON.stringify(["oc/longcat-2.5-free", "oc/flint-40b-free", "openrouter/meituan/longcat-2.5-free"]),
      "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z",
    ]);

    const pruned = await pruneRetiredModels({
      providerAliases: ["opencode", "oc"],
      retiredModelIds: ["longcat-2.5-free"],
      connectionId: "conn-oc",
    });

    expect(pruned.aliases).toEqual(["oc-longcat-2.5-free"]);
    expect(pruned.customModels).toEqual(["oc|longcat-2.5-free|llm"]);
    expect(pruned.combos).toEqual(["9-free"]);
    expect(pruned.syncedModels).toEqual(["conn-oc:longcat-2.5-free"]);

    // opencode's retired id is gone; everything else survives untouched.
    expect(db.get(`SELECT 1 FROM kv WHERE scope='modelAliases' AND key='flint'`)).toBeTruthy();
    expect(db.get(`SELECT 1 FROM kv WHERE scope='modelAliases' AND key='or-longcat'`)).toBeTruthy();
    expect(db.get(`SELECT 1 FROM kv WHERE scope='customModels' AND key='oc|flint-40b-free|llm'`)).toBeTruthy();
    expect(db.get(`SELECT 1 FROM kv WHERE scope='syncedModels' AND key='conn-other:longcat-2.5-free'`)).toBeTruthy();

    const combo = JSON.parse(db.get(`SELECT models FROM combos WHERE id='c1'`).models);
    expect(combo).toEqual(["oc/flint-40b-free", "openrouter/meituan/longcat-2.5-free"]);
  });

  it("keeps a healthy alias whose live id is spelled differently upstream (ollama :cloud)", async () => {
    const db = await freshDb();
    const { pruneRetiredModels } = await import("../../src/lib/db/repos/pruneRetiredModelsRepo.js");

    db.run(`INSERT INTO kv(scope,key,value) VALUES('modelAliases','glm-5.1',?)`, [JSON.stringify("ollama/glm-5.1")]);
    db.run(`INSERT INTO kv(scope,key,value) VALUES('modelAliases','deepseek-v4-pro',?)`, [JSON.stringify("ollama/deepseek-v4-pro")]);

    // The stored alias id is not what the live catalogue reports — reconcile
    // marked nothing stale, so the prune input is empty.
    const pruned = await pruneRetiredModels({
      providerAliases: ["ollama"],
      retiredModelIds: [],
      connectionId: "conn-ollama",
    });

    expect(pruned).toEqual({ aliases: [], customModels: [], combos: [], syncedModels: [] });
    expect(db.get(`SELECT 1 FROM kv WHERE scope='modelAliases' AND key='glm-5.1'`)).toBeTruthy();
    expect(db.get(`SELECT 1 FROM kv WHERE scope='modelAliases' AND key='deepseek-v4-pro'`)).toBeTruthy();
  });

  it("never empties a combo, and only touches this provider's rows", async () => {
    const db = await freshDb();
    const { pruneRetiredModels } = await import("../../src/lib/db/repos/pruneRetiredModelsRepo.js");

    db.run(`INSERT INTO kv(scope,key,value) VALUES('modelAliases','solo-alias',?)`, [JSON.stringify("oc/solo-only-model")]);
    db.run(`INSERT INTO kv(scope,key,value) VALUES('modelAliases','other-provider',?)`, [JSON.stringify("openrouter/solo-only-model")]);
    db.run(`INSERT INTO combos(id, name, kind, models, createdAt, updatedAt) VALUES(?,?,?,?,?,?)`, [
      "c2", "solo", "llm", JSON.stringify(["oc/solo-only-model"]),
      "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z",
    ]);

    const pruned = await pruneRetiredModels({
      providerAliases: ["oc"],
      retiredModelIds: ["solo-only-model"],
      connectionId: "conn-oc",
    });

    expect(pruned.aliases).toEqual(["solo-alias"]);
    expect(pruned.combos).toEqual([]);
    expect(JSON.parse(db.get(`SELECT models FROM combos WHERE id='c2'`).models)).toEqual(["oc/solo-only-model"]);
    expect(db.get(`SELECT 1 FROM kv WHERE scope='modelAliases' AND key='other-provider'`)).toBeTruthy();
  });
});
