import { NextResponse } from "next/server";
import { getSettings, updateSettings } from "@/lib/localDb";
import { resolveUniversalToolsMode, universalToolsLockedByEnv } from "open-sse/translator/concerns/universalToolPrompt.js";
import { normalizeThaiSimpleMode, THAI_SIMPLE_MODES } from "open-sse/rtk/thaiSimple.js";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy";
import { resetComboRotation, normalizePersistedStrategy } from "open-sse/services/combo.js";
import { runQuotaAutoPingTick } from "@/shared/services/quotaAutoPing";
import bcrypt from "bcryptjs";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const SETTINGS_RESPONSE_HEADERS = {
  "Cache-Control": "no-store"
};

// Secrets must never be mass-assigned from request body (CWE-915)
const PROTECTED_SETTING_KEYS = ["password", "mitmSudoEncrypted"];

export async function GET() {
  try {
    const settings = await getSettings();
    const { password, oidcClientSecret, ...safeSettings } = settings;
    safeSettings.oidcConfigured = !!(safeSettings.oidcIssuerUrl && safeSettings.oidcClientId && oidcClientSecret);
    
    const enableRequestLogs = process.env.ENABLE_REQUEST_LOGS === "true";
    const enableTranslator = process.env.ENABLE_TRANSLATOR === "true";

    // Model auto-sync runtime status (last run / interval), for the settings UI.
    let modelAutoSyncStatus = null;
    try {
      const { getModelSyncStatus } = await import("@/shared/services/modelSyncScheduler");
      modelAutoSyncStatus = getModelSyncStatus();
    } catch { /* scheduler module unavailable — leave null */ }
    
    return NextResponse.json({ 
      ...safeSettings, 
      enableRequestLogs,
      enableTranslator,
      modelAutoSyncStatus,
      // Effective universal tools mode: resolveUniversalToolsMode is the single
      // source of truth (env set = authoritative; else DB value, default "auto").
      universalToolsMode: resolveUniversalToolsMode(safeSettings.universalToolsMode),
      thaiSimpleMode: normalizeThaiSimpleMode(safeSettings.thaiSimpleMode),
      // True when env UNIVERSAL_TOOLS_MODE is set — UI toggle should be read-only.
      universalToolsLockedByEnv: universalToolsLockedByEnv(),
      hasPassword: !!password
    }, { headers: SETTINGS_RESPONSE_HEADERS });
  } catch (error) {
    console.log("Error getting settings:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function PATCH(request) {
  try {
    const body = await request.json();

    // Strip protected secrets before any internal handling sets them
    for (const key of PROTECTED_SETTING_KEYS) delete body[key];

    // If updating password, hash it
    if (body.newPassword) {
      const settings = await getSettings();
      const currentHash = settings.password;

      // Verify current password if it exists
      if (currentHash) {
        if (!body.currentPassword) {
          return NextResponse.json({ error: "Current password required" }, { status: 400 });
        }
        const isValid = await bcrypt.compare(body.currentPassword, currentHash);
        if (!isValid) {
          return NextResponse.json({ error: "Invalid current password" }, { status: 401 });
        }
      } else {
        // First time setting password, no current password needed
        // Allow empty currentPassword or default "123456"
        if (body.currentPassword && body.currentPassword !== "123456") {
           return NextResponse.json({ error: "Invalid current password" }, { status: 401 });
        }
      }

      const salt = await bcrypt.genSalt(10);
      body.password = await bcrypt.hash(body.newPassword, salt);
      delete body.newPassword;
      delete body.currentPassword;
    }

    if (Object.prototype.hasOwnProperty.call(body, "oidcClientSecret")) {
      if (!body.oidcClientSecret || !String(body.oidcClientSecret).trim()) {
        delete body.oidcClientSecret;
      }
    }

    // Validate universal tools mode at the trust boundary: only "auto" | "off".
    // Reject anything else instead of persisting a value that would break the
    // runtime type checks downstream.
    if (Object.prototype.hasOwnProperty.call(body, "universalToolsMode")) {
      // Env-set is authoritative: refuse PATCH so the toggle can't fight the
      // env kill-switch (MEDIUM #3) — the UI disables it via universalToolsLockedByEnv.
      if (universalToolsLockedByEnv()) {
        return NextResponse.json(
          { error: "universalToolsMode is locked by the UNIVERSAL_TOOLS_MODE env var" },
          { status: 403 }
        );
      }
      const mode = String(body.universalToolsMode).toLowerCase();
      if (mode !== "auto" && mode !== "off") {
        return NextResponse.json({ error: "universalToolsMode must be 'auto' or 'off'" }, { status: 400 });
      }
      body.universalToolsMode = mode;
    }

    // Validate reasoningEffortCap at the trust boundary: only "off" | "low" | "medium".
    if (Object.prototype.hasOwnProperty.call(body, "reasoningEffortCap")) {
      const cap = typeof body.reasoningEffortCap === "string"
        ? body.reasoningEffortCap.trim().toLowerCase()
        : "";
      if (cap !== "off" && cap !== "low" && cap !== "medium") {
        return NextResponse.json(
          { error: "reasoningEffortCap must be 'off', 'low', or 'medium'" },
          { status: 400 }
        );
      }
      body.reasoningEffortCap = cap;
    }

    for (const boolKey of ["sessionAffinityEnabled", "loopBreakerEnabled"]) {
      if (Object.prototype.hasOwnProperty.call(body, boolKey) && typeof body[boolKey] !== "boolean") {
        return NextResponse.json(
          { error: `${boolKey} must be a boolean` },
          { status: 400 }
        );
      }
    }

    // Model auto-sync toggle — validate at the boundary so a stray value cannot
    // flip the scheduler on by truthiness.
    if (Object.prototype.hasOwnProperty.call(body, "modelAutoSync")) {
      const enabled = body?.modelAutoSync?.enabled;
      if (typeof enabled !== "boolean") {
        return NextResponse.json(
          { error: "modelAutoSync.enabled must be a boolean" },
          { status: 400 }
        );
      }
      body.modelAutoSync = { enabled };
    }

    if (Object.prototype.hasOwnProperty.call(body, "thaiSimpleMode")) {
      const mode = typeof body.thaiSimpleMode === "string" ? body.thaiSimpleMode.trim().toLowerCase() : "";
      if (!Object.values(THAI_SIMPLE_MODES).includes(mode)) {
        return NextResponse.json(
          { error: "thaiSimpleMode must be 'off', 'auto', or 'all'" },
          { status: 400 }
        );
      }
      body.thaiSimpleMode = mode;
    }

    // Normalize persisted strategy strings at the trust boundary BEFORE
    // persisting: a raw PATCH can otherwise store a value the gateway cannot
    // run (stale UI copy, hand-edited settings, legacy aliases). Fail-open —
    // normalize + warn, never 400 — so old clients keep working.
    if (Object.prototype.hasOwnProperty.call(body, "comboStrategy")) {
      body.comboStrategy = normalizePersistedStrategy(body.comboStrategy);
    }
    if (body.comboStrategies && typeof body.comboStrategies === "object") {
      for (const [name, entry] of Object.entries(body.comboStrategies)) {
        if (entry && typeof entry === "object" && Object.prototype.hasOwnProperty.call(entry, "fallbackStrategy")) {
          entry.fallbackStrategy = normalizePersistedStrategy(entry.fallbackStrategy, name);
        }
      }
    }

    const settings = await updateSettings(body);

    // Apply outbound proxy settings immediately (no restart required)
    if (
      Object.prototype.hasOwnProperty.call(body, "outboundProxyEnabled") ||
      Object.prototype.hasOwnProperty.call(body, "outboundProxyUrl") ||
      Object.prototype.hasOwnProperty.call(body, "outboundNoProxy")
    ) {
      applyOutboundProxyEnv(settings);
    }

    // Invalidate combo rotation state when strategy settings change
    if (
      Object.prototype.hasOwnProperty.call(body, "comboStrategy") ||
      Object.prototype.hasOwnProperty.call(body, "comboStickyRoundRobinLimit") ||
      Object.prototype.hasOwnProperty.call(body, "comboStrategies")
    ) {
      resetComboRotation();
    }

    if (
      Object.prototype.hasOwnProperty.call(body, "claudeAutoPing") ||
      Object.prototype.hasOwnProperty.call(body, "codexAutoPing")
    ) {
      // Run once immediately after opt-in changes so users don't wait for the next scheduler tick.
      runQuotaAutoPingTick().catch((error) => {
        console.warn("[AutoPing] settings-triggered tick failed:", error.message);
      });
    }

    // Model auto-sync toggle: start/stop the timer, and run once right away on
    // opt-in so the user sees the pruning happen instead of waiting 6h.
    if (Object.prototype.hasOwnProperty.call(body, "modelAutoSync")) {
      const { configureModelSync, runModelSyncTick } = await import(
        "@/shared/services/modelSyncScheduler"
      );
      await configureModelSync(settings);
      if (settings?.modelAutoSync?.enabled === true) {
        runModelSyncTick({ reason: "enabled" }).catch((error) => {
          console.warn("[ModelSync] settings-triggered tick failed:", error.message);
        });
      }
    }

    const { password, oidcClientSecret, ...safeSettings } = settings;
    safeSettings.oidcConfigured = !!(safeSettings.oidcIssuerUrl && safeSettings.oidcClientId && oidcClientSecret);
    // Align PATCH response with GET effective mode so the UI doesn't drift
    // (single source of truth: resolveUniversalToolsMode).
    safeSettings.universalToolsMode = resolveUniversalToolsMode(safeSettings.universalToolsMode);
    safeSettings.universalToolsLockedByEnv = universalToolsLockedByEnv();
    safeSettings.thaiSimpleMode = normalizeThaiSimpleMode(safeSettings.thaiSimpleMode);
    return NextResponse.json(safeSettings, { headers: SETTINGS_RESPONSE_HEADERS });
  } catch (error) {
    console.log("Error updating settings:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
