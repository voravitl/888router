import { describe, expect, it } from "vitest";
import { PROVIDER_MODELS, getModelSupportedFormats } from "../../open-sse/config/providerModels.js";
import { PROVIDERS } from "../../open-sse/config/providers.js";
import { resolveTransport } from "../../open-sse/services/provider.js";

// Chat-only models (no /messages, no /responses support on opencode-go)
const CHAT_ONLY = ["glm-5.3-flash", "kimi-k2.7-code"];
// Models that also expose the Anthropic /messages endpoint
const CLAUDE_CAPABLE = ["minimax-m3", "qwen3.7-plus"];
// Models that also expose the OpenAI /responses endpoint
const RESPONSES_CAPABLE = ["deepseek-v4-pro"];
// New seed ids added to cover the full Go docs endpoint table (longcat, hy, grok,
// gpt-luna, muse-spark-contributor, deepseek variants) — docs 2026-09-28.

// Mirror of chatCore's per-model transport guard: use the sourceFormat-matched
// transport only when the model declares support for that sourceFormat.
function pickTransport(provider, sourceFormat, alias, model) {
  const supported = getModelSupportedFormats(alias, model);
  const rt = resolveTransport(provider, sourceFormat);
  return supported?.includes(sourceFormat) ? rt : null;
}

describe("OpenCode Go model catalog", () => {
  it("matches the static seed IDs (live catalog arrives via modelsFetcher)", () => {
    // Static seed is the supportedFormats truth + offline fallback (FULL —
    // trimmed-seed regressed claude/responses routing). The live catalog
    // (GET /zen/go/v1/models, 36 ids) arrives via the dedicated opencode-go
    // resolver in v1/models + dashboard, so new upstream models need no
    // registry edit. This test pins the seed contract, not the live list.
    const ids = (PROVIDER_MODELS["opencode-go"] || []).map((m) => m.id);
    expect(ids).toEqual([
      "glm-5.3-flash", "glm-5.3",
      "kimi-k3", "kimi-k2.7-code", "kimi-k3.1-pro",
      "longcat-2.5",
      "deepseek-v4-pro", "deepseek-v4.1-flash",
      "mimo-v2.6-flash", "mimo-v2.6-pro",
      "hy4-preview", "hy4", "hy3", "step-5-preview",
      "beam-contributor", "iceman-contributor-free",
      "minimax-m3", "minimax-m3.1-flash",
      "qwen3.8-max", "qwen3.8-flash", "qwen3.7-plus",
      "grok-4.7",
      "gpt-6-luna", "gpt-5.6-luna",
      "muse-spark-1.3-contributor", "muse-spark-1.2-contributor",
      "gemini-4-argon", "claude-haiku-5-5",
      "hy4-flash", "qwen4-max",
    ]);
  });

  it("does NOT advertise ids the upstream deprecated (410 ModelDeprecated / 400 isn't included in Go)", () => {
    // Live probes through the gateway: longcat-2.5-free -> "Use longcat-2.5
    // instead"; glm-5.2 -> "Use glm-5.3 instead"; longcat-2.0 -> "Use
    // longcat-2.5 instead"; beam-free -> "Use beam-contributor instead";
    // hy4-flash-free -> 400 "isn't included in OpenCode Go".
    for (const retired of ["glm-5.2", "longcat-2.0", "longcat-2.5-free", "beam-free", "hy4-flash-free"]) {
      expect(
        (PROVIDER_MODELS["opencode-go"] || []).find((m) => m.id === retired),
        `opencode-go must not advertise retired id ${retired}`
      ).toBeUndefined();
    }
  });

  it("declares a live modelsFetcher so new upstream models sync without edits", async () => {
    const REGISTRY = (await import("../../open-sse/providers/registry/index.js")).default;
    const entry = REGISTRY.find((r) => r.id === "opencode-go");
    expect(entry?.modelsFetcher).toMatchObject({
      url: "https://opencode.ai/zen/go/v1/models",
      type: "opencode-go",
    });
  });
});

describe("OpenCode Go per-model supportedFormats", () => {
  it("declares [claude] for MiniMax + Qwen models (docs canonical endpoint)", () => {
    for (const m of CLAUDE_CAPABLE) {
      expect(getModelSupportedFormats("opencode-go", m)).toEqual(["claude"]);
    }
  });

  it("declares [openai] for DeepSeek models (docs canonical; region-gated upstream)", () => {
    for (const m of RESPONSES_CAPABLE) {
      expect(getModelSupportedFormats("opencode-go", m)).toEqual(["openai"]);
    }
  });

  it("declares [openai] only for chat-only models (GLM/Kimi/MiMo) → guards /messages routing", () => {
    for (const m of CHAT_ONLY) {
      expect(getModelSupportedFormats("opencode-go", m)).toEqual(["openai"]);
    }
  });
});

describe("OpenCode Go multi-endpoint transports", () => {
  it("declares openai / claude / openai-responses transports", () => {
    const formats = (PROVIDERS["opencode-go"].transports || []).map((t) => t.format);
    expect(formats).toEqual(["openai", "claude", "openai-responses"]);
  });

  it("resolveTransport picks the endpoint matching the client sourceFormat", () => {
    expect(resolveTransport("opencode-go", "claude").baseUrl).toBe("https://opencode.ai/zen/go/v1/messages");
    expect(resolveTransport("opencode-go", "openai-responses").baseUrl).toBe("https://opencode.ai/zen/go/v1/responses");
    expect(resolveTransport("opencode-go", "openai").baseUrl).toBe("https://opencode.ai/zen/go/v1/chat/completions");
  });

  it("uses x-api-key + anthropicVersion on the claude transport", () => {
    const t = resolveTransport("opencode-go", "claude");
    expect(t.auth.header).toBe("x-api-key");
    expect(t.auth.anthropicVersion).toBe(true);
  });
});

describe("OpenCode Go per-model transport guard (chatCore logic)", () => {
  it("routes MiniMax/Qwen + claude-format client to /messages", () => {
    for (const m of CLAUDE_CAPABLE) {
      expect(pickTransport("opencode-go", "claude", "opencode-go", m)?.baseUrl).toBe("https://opencode.ai/zen/go/v1/messages");
    }
  });

  it("does NOT route chat-only models to /messages on a claude-format request", () => {
    for (const m of CHAT_ONLY) {
      expect(pickTransport("opencode-go", "claude", "opencode-go", m)).toBeNull();
    }
  });

  it("does NOT route DeepSeek to /responses on a responses-format request (docs canonical = chat/completions)", () => {
    for (const m of RESPONSES_CAPABLE) {
      expect(pickTransport("opencode-go", "openai-responses", "opencode-go", m)).toBeNull();
    }
  });

  it("routes Grok/GPT-Luna/Muse-Spark to /responses", () => {
    for (const m of ["grok-4.7", "gpt-6-luna", "gpt-5.6-luna", "muse-spark-1.3-contributor"]) {
      expect(pickTransport("opencode-go", "openai-responses", "opencode-go", m)?.baseUrl).toBe("https://opencode.ai/zen/go/v1/responses");
    }
  });

  it("does NOT route MiniMax (no responses support) to /responses", () => {
    for (const m of CLAUDE_CAPABLE) {
      expect(pickTransport("opencode-go", "openai-responses", "opencode-go", m)).toBeNull();
    }
  });

  it("routes chat-only seed models via Chat Completions only (not /messages or /responses)", () => {
    // Representative chat-only seed id (glm-5.3-flash); all CHAT_ONLY ids share
    // the same openai-only declaration.
    expect(getModelSupportedFormats("opencode-go", "glm-5.3-flash")).toEqual(["openai"]);
    expect(pickTransport("opencode-go", "openai", "opencode-go", "glm-5.3-flash")?.baseUrl).toBe(
      "https://opencode.ai/zen/go/v1/chat/completions",
    );
    expect(pickTransport("opencode-go", "claude", "opencode-go", "glm-5.3-flash")).toBeNull();
    expect(pickTransport("opencode-go", "openai-responses", "opencode-go", "glm-5.3-flash")).toBeNull();
  });
});
