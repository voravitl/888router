import { initConsoleLogCapture } from "@/lib/consoleLogBuffer";

// Hook Node console into the shared ring buffer as soon as the server boots,
// so startup, token-refresh, and /v1 proxy traffic before visiting /dashboard/console-log
// are already buffered when the SSE viewer connects.
export async function register() {
  if (
    process.env.NEXT_RUNTIME === "nodejs" &&
    process.env.NEXT_PHASE !== "phase-production-build"
  ) {
    initConsoleLogCapture();

    // Start the model auto-sync scheduler here, not from a page module: the
    // dashboard pages are prerendered, so a page-side start never runs in a
    // production build and the scheduler stayed off while every page returned
    // 200 (OCSYNC-002 headed evidence). Idempotent — a second start is a no-op.
    try {
      const [{ getSettings }, { configureModelSync }] = await Promise.all([
        import("@/lib/localDb"),
        import("@/shared/services/modelSyncScheduler"),
      ]);
      await configureModelSync(await getSettings());
    } catch (error) {
      // A broken settings row must not take the server down at boot.
      console.warn("[ModelSync] boot start skipped:", error?.message || error);
    }
  }
}
