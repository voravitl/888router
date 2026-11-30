import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// A successful client sync declares which ids upstream still serves. Anything
// else this provider used to advertise must stop being advertised everywhere:
// alias row, custom-model row, combo member, and the syncedModels ghost.
// Live evidence this guards: oc/longcat-2.5-free answered 410 ModelDeprecated
// from combo 9-free for days after upstream retired it.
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
  it("removes retired aliases, custom rows, combo members and ghost sync rows", async () => {
    const db = await freshDb();
    const { pruneRetiredModels } = await import("../../src/lib/db/repos/pruneRetiredModelsRepo.js");

    const put = (scope, key, value) =>
      db.run(`INSERT INTO kv(scope, key, value) VALUES(?, ?, ?)`, [scope, key, JSON.stringify(value)]);

    put("modelAliases", "oc-longcat-2.5-free", "oc/longcat-2.5-free");
    put("modelAliases", "flint", "oc/flint-40b-free");
    put("modelAliases", "or-longcat", "openrouter/meituan/longcat-2.5-free");
    put("customModels", "oc|longcat-2.5-free|llm", { providerAlias: "oc", id: "longcat-2.5-free" });
    put("customModels", "oc|flint-40b-free|llm", { providerAlias: "oc", id: "flint-40b-free" });
    put("syncedModels", "conn-oc:longcat-2.5-free", { status: "stale", missingSince: "2026-11-23T00:00:00Z" });
    put("syncedModels", "conn-oc:flint-40b-free", { status: "active" });
    put("syncedModels", "conn-other:longcat-2.5-free", { status: "active" });
    db.run(`INSERT INTO combos(id, name, kind, models, createdAt, updatedAt) VALUES(?,?,?,?,?,?)`, [
      "c1", "9-free", "llm",
      JSON.stringify(["oc/longcat-2.5-free", "oc/flint-40b-free", "openrouter/meituan/longcat-2.5-free"]),
      "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z",
    ]);

    const pruned = await pruneRetiredModels({
      providerAliases: ["opencode", "oc"],
      liveModelIds: ["flint-40b-free", "beam-free"],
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

  it("never prunes on an empty live catalogue, and never empties a combo", async () => {
    const db = await freshDb();
    const { pruneRetiredModels } = await import("../../src/lib/db/repos/pruneRetiredModelsRepo.js");

    // The DB adapter is process-cached, so both cases can share one file.
    // Use ids unique to this case so the first case's leftovers cannot leak in.
    db.run(`INSERT INTO kv(scope, key, value) VALUES('modelAliases','solo-alias',?)`, [JSON.stringify("oc/solo-only-model")]);
    db.run(`INSERT INTO combos(id, name, kind, models, createdAt, updatedAt) VALUES(?,?,?,?,?,?)`, [
      "c2", "solo", "llm", JSON.stringify(["oc/solo-only-model"]),
      "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z",
    ]);

    const empty = await pruneRetiredModels({ providerAliases: ["oc"], liveModelIds: [], connectionId: "conn-oc" });
    expect(empty).toEqual({ aliases: [], customModels: [], combos: [], syncedModels: [] });

    const allDead = await pruneRetiredModels({ providerAliases: ["oc"], liveModelIds: ["other"], connectionId: "conn-oc" });
    expect(allDead.aliases).toContain("solo-alias");
    // The combo whose only member is retired is left alone, not emptied.
    expect(allDead.combos).not.toContain("solo");
    expect(JSON.parse(db.get(`SELECT models FROM combos WHERE id='c2'`).models)).toEqual(["oc/solo-only-model"]);
  });
});
