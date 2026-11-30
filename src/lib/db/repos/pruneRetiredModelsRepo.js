/**
 * Prune models a provider's live catalogue no longer serves.
 *
 * Driven by the ids that `reconcileSyncedModelsForConnection` just transitioned
 * from `active` to `stale` — i.e. ids this connection PREVIOUSLY reported as
 * served and upstream stopped returning. That set is the only safe input:
 *
 *   A "not in the live list" comparison is NOT evidence a model died. Upstream
 *   catalogues spell ids differently from the stored form (ollama answers
 *   `glm-5.3:cloud` while the alias row says `ollama/glm-5.3`), so subtracting
 *   the live list from the rows deleted 492 perfectly healthy aliases on
 *   2026-11-30 (v0.15.280) across ollama, openrouter, nousresearch, nvidia.
 *   A manual alias that was never synced has no record and must never be
 *   touched.
 *
 * Scope: only rows that belong to THIS provider's alias set, so syncing
 * opencode never removes an id from openrouter that happens to share a name.
 *
 * Deliberately NOT pruned here: `modelCapabilities` (lookups for a retired id
 * are harmless; the runtime gates on syncedModels/the registry).
 */
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

/**
 * @param {object} args
 * @param {string[]} args.providerAliases  every spelling a stored model string
 *   may use for this provider (id + primary alias + aliases[]).
 * @param {string[]} args.retiredModelIds  ids this connection previously served
 *   and no longer does (the `stale` transitions from reconcile). Required —
 *   an empty list prunes nothing.
 * @param {string} [args.connectionId]  the connection just synced; its ghost
 *   rows are the only ones removed.
 * @returns {Promise<{aliases: string[], customModels: string[], combos: string[], syncedModels: string[]}>}
 */
export async function pruneRetiredModels({ providerAliases, retiredModelIds, connectionId }) {
  const removed = { aliases: [], customModels: [], combos: [], syncedModels: [] };
  const aliases = Array.isArray(providerAliases) ? providerAliases.filter(Boolean) : [];
  if (aliases.length === 0) return removed;
  const retired = new Set(
    (Array.isArray(retiredModelIds) ? retiredModelIds : []).filter(Boolean).map(String)
  );
  if (retired.size === 0) return removed;

  const aliasSet = new Set(aliases);
  const splitRef = (ref) => {
    if (typeof ref !== "string") return null;
    const slash = ref.indexOf("/");
    if (slash <= 0) return null;
    return { prefix: ref.slice(0, slash), id: ref.slice(slash + 1) };
  };
  const isRetiredRef = (ref) => {
    const parts = splitRef(ref);
    if (!parts || !aliasSet.has(parts.prefix)) return false;
    return retired.has(parts.id);
  };

  const db = await getAdapter();

  db.transaction(() => {
    // modelAliases: key = alias, value = "provider/model"
    for (const row of db.all(`SELECT key, value FROM kv WHERE scope = 'modelAliases'`)) {
      const target = parseJson(row.value, null);
      if (!isRetiredRef(target)) continue;
      db.run(`DELETE FROM kv WHERE scope = 'modelAliases' AND key = ?`, [row.key]);
      removed.aliases.push(row.key);
    }

    // customModels: key = "providerAlias|id|type"
    for (const row of db.all(`SELECT key, value FROM kv WHERE scope = 'customModels'`)) {
      const parts = String(row.key).split("|");
      if (parts.length < 2) continue;
      const [providerAlias, modelId] = parts;
      if (!aliasSet.has(providerAlias) || !retired.has(modelId)) continue;
      db.run(`DELETE FROM kv WHERE scope = 'customModels' AND key = ?`, [row.key]);
      removed.customModels.push(row.key);
    }

    // combos: models is a JSON array of "provider/model" strings (may nest combo names)
    for (const combo of db.all(`SELECT id, name, models FROM combos`)) {
      const models = parseJson(combo.models, []);
      if (!Array.isArray(models)) continue;
      const kept = models.filter((ref) => !isRetiredRef(ref));
      if (kept.length === models.length) continue;
      if (kept.length === 0) {
        // Never empty a combo out from under the user; the runtime skips the
        // dead member instead.
        continue;
      }
      db.run(`UPDATE combos SET models = ?, updatedAt = ? WHERE id = ?`, [
        stringifyJson(kept),
        new Date().toISOString(),
        combo.id,
      ]);
      removed.combos.push(combo.name || combo.id);
    }

    // syncedModels: drop this connection's ghost row for a retired id. It is
    // what filterAutoComboModelsByRuntime reads to decide "unknown vs stale",
    // and a permanently-stale row keeps re-reporting a model that is gone.
    if (connectionId) {
      const prefix = `${connectionId}:`;
      for (const modelId of retired) {
        const key = `${prefix}${modelId}`;
        const res = db.run(`DELETE FROM kv WHERE scope = 'syncedModels' AND key = ?`, [key]);
        if ((res?.changes ?? 0) > 0) removed.syncedModels.push(key);
      }
    }
  });

  return removed;
}
