import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Pressing "Sync OpenCode" used to answer only `modelCount` per provider, so an
// unserved combo member stayed invisible: "Synced N models", no warning. The
// providers route already computes `comboIssues`; this route must pass the
// union through and the Combos page must show it.
const readRepoFile = (relPath) =>
  readFileSync(fileURLToPath(new URL(`../../${relPath}`, import.meta.url)), "utf8");

const mocks = vi.hoisted(() => ({
  execSync: vi.fn(),
  providerModelsGet: vi.fn(),
}));

vi.mock("child_process", () => ({ execSync: mocks.execSync }));

vi.mock("@/app/api/providers/[id]/models/route.js", () => ({
  GET: mocks.providerModelsGet,
}));

const providerBody = (id, extra = {}) => ({
  provider: id,
  connectionId: `public:${id}`,
  models: [{ id: "m1" }],
  ...extra,
});

const respond = (body) => ({ status: 200, json: async () => body });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.execSync.mockReturnValue("Found 2 models");
});

afterEach(() => {
  vi.clearAllMocks();
});

async function postSync() {
  const { POST } = await import("../../src/app/api/sync-opencode/route.js");
  const res = await POST();
  return { res, body: await res.json() };
}

describe("AC2: POST /api/sync-opencode returns the union of both providers' comboIssues", () => {
  it("AC2: passes comboIssues from both opencode and opencode-go through", async () => {
    mocks.providerModelsGet.mockImplementation(async (_req, { params }) => {
      const { id } = await params;
      if (id === "opencode-go") {
        return respond(
          providerBody(id, {
            comboIssues: [
              {
                combo: "hf-go",
                member: "ocg/hy4-flash-free",
                reason: "hy4-flash-free is not in the live opencode-go catalogue",
                suggestion: "ocg/hy4-flash",
              },
            ],
          }),
        );
      }
      return respond(
        providerBody(id, {
          comboIssues: [
            {
              combo: "hf-zen",
              member: "oc/glm-5.3-flash-free",
              reason: "glm-5.3-flash-free is not in the live opencode catalogue",
              suggestion: null,
            },
          ],
        }),
      );
    });

    const { body } = await postSync();

    expect(body.success).toBe(true);
    expect(body.comboIssues).toEqual([
      {
        combo: "hf-zen",
        member: "oc/glm-5.3-flash-free",
        reason: expect.any(String),
        suggestion: null,
      },
      {
        combo: "hf-go",
        member: "ocg/hy4-flash-free",
        reason: expect.any(String),
        suggestion: "ocg/hy4-flash",
      },
    ]);
  });

  it("AC2: de-duplicates the same combo + member reported by both providers", async () => {
    const shared = {
      combo: "hf-shared",
      member: "oc/hy4-flash-free",
      reason: "hy4-flash-free is not in the live catalogue",
      suggestion: null,
    };
    mocks.providerModelsGet.mockImplementation(async (_req, { params }) => {
      const { id } = await params;
      return respond(providerBody(id, { comboIssues: [shared] }));
    });

    const { body } = await postSync();
    expect(body.comboIssues).toEqual([shared]);
  });

  it("AC2: keeps a member that differs only by combo or only by member", async () => {
    mocks.providerModelsGet.mockImplementation(async (_req, { params }) => {
      const { id } = await params;
      if (id === "opencode-go") {
        return respond(
          providerBody(id, {
            comboIssues: [
              { combo: "hf-a", member: "ocg/x-free", reason: "r", suggestion: null },
              { combo: "hf-a", member: "ocg/y-free", reason: "r", suggestion: null },
            ],
          }),
        );
      }
      return respond(
        providerBody(id, {
          comboIssues: [{ combo: "hf-b", member: "ocg/x-free", reason: "r", suggestion: null }],
        }),
      );
    });

    const { body } = await postSync();
    expect(body.comboIssues.map((i) => `${i.combo}|${i.member}`)).toEqual([
      "hf-b|ocg/x-free",
      "hf-a|ocg/x-free",
      "hf-a|ocg/y-free",
    ]);
  });

  it("AC2: returns an empty list when neither provider reports an issue", async () => {
    mocks.providerModelsGet.mockImplementation(async (_req, { params }) => {
      const { id } = await params;
      return respond(providerBody(id));
    });

    const { body } = await postSync();
    expect(body.comboIssues).toEqual([]);
  });

  it("AC4: a failing provider contributes no comboIssues and breaks nothing", async () => {
    mocks.providerModelsGet.mockImplementation(async (_req, { params }) => {
      const { id } = await params;
      if (id === "opencode") throw new Error("upstream down");
      return respond(
        providerBody(id, {
          comboIssues: [{ combo: "hf-go", member: "ocg/hy4-flash-free", reason: "r", suggestion: null }],
        }),
      );
    });

    const { body } = await postSync();
    expect(body.success).toBe(true);
    expect(body.comboIssues).toHaveLength(1);
    expect(body.results.find((r) => r.provider === "opencode").ok).toBe(false);
  });
});

describe("AC3: the Combos page warns with each issue, and keeps the toast when empty", () => {
  const page = () => readRepoFile("src/app/(dashboard)/dashboard/combos/page.js");

  it("AC3: renders each issue as `<combo>: <member> → <suggestion|no replacement>`", () => {
    const src = page();
    // The exact user-visible line, with the fallback for a member that has no
    // replacement: a warning that says only "broken" is not actionable.
    expect(src).toMatch(/\$\{[^}]*\.combo\}:\s*\$\{[^}]*\.member\}\s*→\s*\$\{/);
    expect(src).toMatch(/no replacement/);
  });

  it("AC3: the page reads comboIssues from the sync response and shows it only when non-empty", () => {
    const src = page();
    // Read from the sync response, stored in state, and rendered behind a
    // length check so the success toast stays the only feedback when clean.
    expect(src).toMatch(/data\.comboIssues/);
    expect(src).toMatch(/(comboIssues(\.length)?\s*(>\s*0|\?\s*\.length)|comboIssues\.length\s*>\s*0)/);
    expect(src).toMatch(/message\.success\(/);
  });
});
