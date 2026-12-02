/**
 * Model-catalog auto-sync scheduler.
 *
 * A provider's model catalogue drifts: ids get retired upstream (opencode's
 * `longcat-2.5-free` → 410 ModelDeprecated). Pruning those references lives in
 * `pruneRetiredModels` and only runs when a sync actually happened, so without
 * a schedule the stale rows sit there until somebody opens the provider page.
 *
 * This ticker calls the same endpoint the dashboard calls
 * (`GET /api/providers/{id}/models`) for every active connection, which stamps,
 * reconciles AND prunes — one code path, no second implementation to drift.
 *
 * Safety: that endpoint only reconciles/prunes on a NON-EMPTY live upstream
 * response (static fallbacks pass `reconcile: false`), so a provider that is
 * down or rate-limited loses nothing.
 */
import { getSettings, getProviderConnections } from "@/lib/localDb";
import { MODEL_SYNC_CONFIG } from "@/shared/constants/config";

const C = MODEL_SYNC_CONFIG;

// Survive Next.js hot reload; one scheduler per server process.
const g = (global.__modelSync ??= {
  interval: null,
  running: false,
  lastRunAt: null,
  lastResult: null,
});

/**
 * Default on: a settings row written before `modelAutoSync` existed has no such
 * key, and treating that as "off" left every catalogue refreshing only when a
 * provider page happened to be opened. Only an explicit false disables it.
 */
export function isModelSyncEnabled(settings) {
  return settings?.modelAutoSync?.enabled !== false;
}

// Providers whose model list is not a live upstream catalogue fetch: OAuth CLIs
// and compatible endpoints are handled, but a few are purely static seeds.
// Keep the list short and explicit — a wrong entry here burns a real request.
const SKIP_PROVIDERS = new Set(["firecrawl"]);

/**
 * Sync every active connection once. Never throws; one provider failing must
 * not stop the rest.
 */
export async function runModelSyncTick({ reason = "scheduled" } = {}) {
  if (g.running) return null;
  g.running = true;
  const started = Date.now();
  const summary = { reason, synced: 0, failed: 0, skipped: 0, providers: [] };

  try {
    const connections = (await getProviderConnections()) || [];
    const active = connections.filter((c) => c && c.isActive !== false && c.provider);

    for (const conn of active) {
      if (SKIP_PROVIDERS.has(conn.provider)) {
        summary.skipped += 1;
        continue;
      }
      try {
        const { GET } = await import("@/app/api/providers/[id]/models/route.js");
        const res = await GET(new Request(`http://localhost/api/providers/${conn.id}/models`), {
          params: Promise.resolve({ id: conn.id }),
        });
        const body = await res.json().catch(() => ({}));
        const count = Array.isArray(body?.models) ? body.models.length : 0;
        if (res.ok && count > 0) {
          summary.synced += 1;
          summary.providers.push({ provider: conn.provider, connectionId: conn.id, models: count });
        } else {
          summary.failed += 1;
          summary.providers.push({
            provider: conn.provider,
            connectionId: conn.id,
            error: body?.error || body?.warning || `HTTP ${res.status}`,
          });
        }
      } catch (error) {
        summary.failed += 1;
        summary.providers.push({
          provider: conn.provider,
          connectionId: conn.id,
          error: error?.message || String(error),
        });
      }
    }

    try {
      const { ensureOpenCodeFreeNoTrainFresh } = await import("open-sse/services/opencodeFreeNoTrain.js");
      await ensureOpenCodeFreeNoTrainFresh({ force: true });
    } catch {}
  } catch (error) {
    console.warn("[ModelSync] tick error:", error?.message || error);
  } finally {
    g.running = false;
    g.lastRunAt = new Date().toISOString();
    summary.durationMs = Date.now() - started;
    g.lastResult = summary;
    console.log(
      `[ModelSync] ${summary.reason}: synced=${summary.synced} failed=${summary.failed} skipped=${summary.skipped} in ${summary.durationMs}ms`
    );
  }

  return summary;
}

export function getModelSyncStatus() {
  return {
    running: g.running,
    lastRunAt: g.lastRunAt,
    lastResult: g.lastResult,
    intervalMs: C.tickIntervalMs,
    started: g.interval !== null,
  };
}

export function startModelSync() {
  if (g.interval) return;
  console.log(`[ModelSync] scheduler started (every ${Math.round(C.tickIntervalMs / 3600000)}h)`);
  // Do not fire on boot: container restarts (watchtower, OOM revive) would
  // otherwise hit every upstream at once. The first tick comes after the
  // interval, or immediately when the user enables the toggle.
  g.interval = setInterval(() => {
    runModelSyncTick().catch(() => {});
  }, C.tickIntervalMs);
  if (g.interval.unref) g.interval.unref();
}

export function stopModelSync() {
  if (!g.interval) return;
  clearInterval(g.interval);
  g.interval = null;
  console.log("[ModelSync] scheduler stopped");
}

/** Apply a settings change (called from the settings route and at boot). */
export async function configureModelSync(settings) {
  if (isModelSyncEnabled(settings)) startModelSync();
  else stopModelSync();
}
