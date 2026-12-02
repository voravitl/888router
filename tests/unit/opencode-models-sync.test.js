import { describe, it, expect } from "vitest";
import { providerSupportsModelSync, isPublicModelsProvider } from "../../src/shared/constants/providers.js";
import opencodeRegistry from "open-sse/providers/registry/opencode.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { FILTERS } from "../../src/app/api/providers/suggested-models/filters.js";

describe("OpenCode Model Sync Support", () => {
  it("should confirm providerSupportsModelSync returns true for opencode", () => {
    expect(providerSupportsModelSync("opencode")).toBe(true);
    expect(providerSupportsModelSync("opencode-go")).toBe(true);
  });

  it("should verify isPublicModelsProvider correctly identifies opencode free providers", () => {
    expect(isPublicModelsProvider("opencode")).toBe(true);
    expect(isPublicModelsProvider("opencode-zen")).toBe(true);
    expect(isPublicModelsProvider("openai")).toBe(false);
    expect(isPublicModelsProvider("anthropic")).toBe(false);
  });

  it("should include all current free models in opencode static registry", () => {
    // The catalogue lists only models that actually serve (verified live
    // 2026-10-21). The retired ids — mimo-v2.5-free,
    // muse-spark-1.2/1.3-contributor-free, space-bunny-free (HTTP 410) and
    // deepseek-v4-flash-free / ling-3.0-flash-fin-free / jev-1.13-free
    // (HTTP 400) — are pinned as ABSENT in
    // tests/unit/opencode-free-catalogue.test.js, as is
    // minimax-m3.1-flash-free (HTTP 410 ModelDeprecated, retired 2026-10-25).
    const modelIds = opencodeRegistry.models.map((m) => m.id);
    expect(modelIds).toContain("nemotron-3.5-lightning-free");
    expect(modelIds).toContain("nemotron-3.5-super-vl-free");
    expect(modelIds).toContain("mimo-v2.6-flash-free");
    expect(modelIds).toContain("deepseek-v4.1-flash-free");
    expect(modelIds).toContain("flint-40b-free");
    expect(modelIds).toContain("big-pickle");
    expect(modelIds).toContain("iceman-free");
    expect(modelIds).toContain("hy4-flash-free");
    expect(modelIds).toContain("seaglass-alpha-free");
    expect(modelIds).not.toContain("beam-free");
    expect(modelIds).not.toContain("longcat-2.5-free");
    expect(modelIds).not.toContain("inkling-2-small-free");
    expect(modelIds).not.toContain("tidepool-alpha-free");
    expect(modelIds).not.toContain("glm-5.3-flash-free");
    expect(modelIds).not.toContain("pulse-alpha-free");
    expect(modelIds).not.toContain("crouton-alpha-free");
  });

  it("should resolve capabilities correctly for new free models", () => {
    const xPreviewCaps = getCapabilitiesForModel("opencode", "x-preview-f-free");
    expect(xPreviewCaps.reasoning).toBe(true);
    expect(xPreviewCaps.vision).toBe(true);
    expect(xPreviewCaps.thinkingFormat).toBe("openai-low-high-max");
    expect(xPreviewCaps.thinkingCanDisable).toBe(false);
    expect(xPreviewCaps.contextWindow).toBe(1000000);
    expect(xPreviewCaps.maxOutput).toBe(131072);
    expect(xPreviewCaps.videoInput).toBe(false);

    // Provider override SKU (OpenCode Zen limit: 256k / 32k)
    const lagunaCaps = getCapabilitiesForModel("opencode", "laguna-s-2.1-free");
    expect(lagunaCaps.reasoning).toBe(true);
    expect(lagunaCaps.vision).toBe(false);
    expect(lagunaCaps.contextWindow).toBe(256000);
    expect(lagunaCaps.maxOutput).toBe(32000);

    // Family pattern (native 1M / 131k)
    const lagunaFamilyCaps = getCapabilitiesForModel("poolside", "laguna-s-2.1");
    expect(lagunaFamilyCaps.reasoning).toBe(true);
    expect(lagunaFamilyCaps.vision).toBe(false);
    expect(lagunaFamilyCaps.contextWindow).toBe(1048576);
    expect(lagunaFamilyCaps.maxOutput).toBe(32768);

    // OpenCode SKU: Zen HTTP 400s on image_url — strip modalities, keep 1M/131k.
    const museCaps = getCapabilitiesForModel("opencode", "muse-spark-1.2-contributor-free");
    expect(museCaps.reasoning).toBe(true);
    expect(museCaps.vision).toBe(false);
    expect(museCaps.pdf).toBe(false);
    expect(museCaps.audioInput).toBe(false);
    expect(museCaps.videoInput).toBe(false);
    expect(museCaps.contextWindow).toBe(1048576);
    expect(museCaps.maxOutput).toBe(131072);

    const museGoCaps = getCapabilitiesForModel("opencode-go", "muse-spark-1.2-contributor-free");
    expect(museGoCaps.vision).toBe(false);
    const museZenCaps = getCapabilitiesForModel("opencode-zen", "muse-spark-1.2-contributor-free");
    expect(museZenCaps.vision).toBe(false);

    // Family pattern sets text/reasoning capabilities for muse-spark.
    const museFamilyCaps = getCapabilitiesForModel("openai", "muse-spark-1.2");
    expect(museFamilyCaps.vision).toBe(false);
    expect(museFamilyCaps.pdf).toBe(false);

    const nemotronUltraCaps = getCapabilitiesForModel("opencode", "nemotron-3-ultra-free");
    expect(nemotronUltraCaps.reasoning).toBe(true);
    expect(nemotronUltraCaps.vision).toBe(false);
    expect(nemotronUltraCaps.contextWindow).toBe(1000000);
    expect(nemotronUltraCaps.maxOutput).toBe(128000);

    const mimoCaps = getCapabilitiesForModel("opencode", "mimo-v2.5-free");
    expect(mimoCaps.vision).toBe(true);
    expect(mimoCaps.contextWindow).toBe(1048576);
  });

  it("should filter opencode-free suggested models properly", () => {
    const filterFn = FILTERS["opencode-free"];
    const rawList = [
      { id: "claude-sonnet-5" },
      { id: "mimo-v2.5-free" },
      { id: "x-preview-f-free" },
      { id: "big-pickle" },
      { id: "gpt-5" },
    ];
    const filtered = filterFn(rawList);
    expect(filtered).toEqual([
      { id: "mimo-v2.5-free", name: "mimo-v2.5-free" },
      { id: "x-preview-f-free", name: "x-preview-f-free" },
      { id: "big-pickle", name: "big-pickle" },
    ]);
  });
});
