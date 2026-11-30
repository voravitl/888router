/**
 * Prune models that a provider's live catalogue no longer serves.
 *
 * Sync used to only mark an absent id `stale` (syncedModels), which left the
 * dashboard rows (aliases + customModels) and every combo still pointing at it:
 * `oc/longcat-2.5-free` kept answering 410 from a combo for days after
 * upstream retired it. A successful sync is the authoritative "these are the
 * ids that exist" signal, so the rows that reference a retired id go with it.
 *
 * Scope: only rows that belong to THIS provider's alias set, so syncing
 * opencode never removes an id from openrouter that happens to share a name.
 *
 * Deliberately NOT pruned here:
 *   - `syncedModels` ghost rows (kept on purpose, they carry `missingSince`),
 *   - `modelCapabilities` (lookups for a retired id are harmless; the runtime
 *     filters consult `syncedModels`/the registry, not this cache).
 */
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

/**
 * @param {object} args
 * @param {string[]} args.providerAliases  every spelling a stored model string
 *   may use for this provider (id + primary alias + aliases[]).
 * @param {Set<string>|string[]} args.liveModelIds  ids the live sync returned.
 * @param {string} [args.connectionId]  the connection just synced. Ghost rows
 *   are only pruned for THIS connection — another account on the same provider
 *   may legitimately still serve an id this one stopped listing.
 * @returns {Promise<{aliases: string[], customModels: string[], combos: string[], syncedModels: string[]}>}
 *   The keys that were removed, so the caller can log what it dropped.
 */
export async function pruneRetiredModels({ providerAliases, liveModelIds, connectionId }) {
  const removed = { aliases: [], customModels: [], combos: [], syncedModels: [] };
  const aliases = Array.isArray(providerAliases) ? providerAliases.filter(Boolean) : [];
  if (aliases.length === 0) return removed;
  const live = liveModelIds instanceof Set ? liveModelIds : new Set(liveModelIds || []);
  if (live.size === 0) return removed; // never prune on an empty catalogue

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
    return !live.has(parts.id);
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
      if (!aliasSet.has(providerAlias) || live.has(modelId)) continue;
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
        // Never empty a combo out from under the user; leave it and let the
        // runtime skip the dead member.
        continue;
      }
      db.run(`UPDATE combos SET models = ?, updatedAt = ? WHERE id = ?`, [
        stringifyJson(kept),
        new Date().toISOString(),
        combo.id,
      ]);
      removed.combos.push(combo.name || combo.id);
    }

    // syncedModels: drop the ghost row for a retired id. It is what
    // filterAutoComboModelsByRuntime reads to decide "unknown vs stale", and a
    // permanently-stale row keeps re-reporting a model that will never return.
    if (connectionId) {
      const prefix = `${connectionId}:`;
      for (const row of db.all(`SELECT key FROM kv WHERE scope = 'syncedModels'`)) {
        const key = String(row.key);
        if (!key.startsWith(prefix)) continue;
        if (live.has(key.slice(prefix.length))) continue;
        db.run(`DELETE FROM kv WHERE scope = 'syncedModels' AND key = ?`, [row.key]);
        removed.syncedModels.push(key);
      }
    }
  });

  return removed;
}
