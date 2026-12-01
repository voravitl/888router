/**
 * Combo members that the provider's live catalogue does not serve.
 *
 * `pruneRetiredModels` only ever touches ids that went active → stale, so an id
 * that was NEVER synced for a connection (a combo written by hand, or a member
 * copied from the other OpenCode catalogue) stays invisible. This asks the
 * owner's attention without touching anything: read-only, nothing is deleted,
 * rewritten or marked.
 *
 * `suggestion` maps the member onto the spelling that the same pair of
 * catalogues actually serves: the opposite catalogue's exact id first, then the
 * local catalogue's spelling of the same model (`hy4-flash-free` ⇄ `hy4-flash`).
 * No match means `null` — a guess here would be worse than saying nothing.
 */
import { getCombos } from "./combosRepo.js";

const GO_PROVIDER = "opencode-go";
const GO_PREFIX = "ocg";

function splitRef(ref) {
  if (typeof ref !== "string") return null;
  const slash = ref.indexOf("/");
  if (slash <= 0) return null;
  return { prefix: ref.slice(0, slash), id: ref.slice(slash + 1) };
}

/**
 * @param {object} args
 * @param {string} args.provider        the provider just synced (opencode | opencode-go)
 * @param {string[]} args.providerAliases  every prefix a combo member may use for it
 * @param {string[]} args.liveIds       ids the live catalogue served this sync
 * @param {Record<string, string[]>} args.otherCatalogIds  the other OpenCode
 *   catalogue's last-synced ids, keyed by the prefix it is written with (`oc` / `ocg`)
 * @returns {Promise<Array<{combo: string, member: string, reason: string, suggestion: string|null}>>}
 */
export async function findComboIssues({ provider, providerAliases, liveIds, otherCatalogIds } = {}) {
  const live = new Set((Array.isArray(liveIds) ? liveIds : []).filter(Boolean).map(String));
  if (live.size === 0) return [];

  const prefixes = new Set((Array.isArray(providerAliases) ? providerAliases : []).filter(Boolean));
  if (prefixes.size === 0) return [];

  const otherEntry = Object.entries(otherCatalogIds || {}).find(([prefix]) => !prefixes.has(prefix));
  const [otherPrefix, otherIds] = otherEntry || [];
  const other = new Set((otherIds || []).filter(Boolean).map(String));
  const isGo = provider === GO_PROVIDER || prefixes.has(GO_PREFIX);
  const localPrefix = isGo ? GO_PREFIX : "oc";

  const combos = (await getCombos()) || [];
  const issues = [];

  for (const combo of combos) {
    for (const member of combo.models || []) {
      const parts = splitRef(member);
      if (!parts || !prefixes.has(parts.prefix)) continue;
      if (live.has(parts.id)) continue;

      const bare = parts.id.endsWith("-free") ? parts.id.slice(0, -"-free".length) : parts.id;
      let suggestion = null;
      if (otherPrefix && other.has(parts.id)) {
        suggestion = `${otherPrefix}/${parts.id}`;
      } else {
        // Go serves the bare id; Zen serves the -free id. Propose this
        // catalogue's spelling only when it actually lists it.
        const localId = isGo ? (parts.id.endsWith("-free") ? bare : null) : `${bare}-free`;
        if (localId && live.has(localId)) suggestion = `${localPrefix}/${localId}`;
      }

      issues.push({
        combo: combo.name || combo.id,
        member,
        reason: `${parts.id} is not in the live ${provider} catalogue`,
        suggestion,
      });
    }
  }

  return issues;
}
