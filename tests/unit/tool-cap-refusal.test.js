import { describe, it, expect, vi, beforeEach } from "vitest";

const { executeMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
}));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: () => ({
    noAuth: true,
    execute: executeMock,
  }),
}));

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(),
    logConvertedResponse: vi.fn(),
    logError: vi.fn(),
  }),
}));

vi.mock("../../open-sse/utils/stream.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    COLORS: { red: "", reset: "" },
    createPassthroughStreamWithLogger: vi.fn(() => new TransformStream()),
    createSSETransformStreamWithLogger: vi.fn(() => new TransformStream()),
  };
});

vi.mock("uuid", () => ({
  v4: () => "00000000-0000-4000-8000-000000000000",
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

vi.mock("../../open-sse/translator/concerns/image.js", () => ({
  encodeDataUri: (mimeType, base64) => `data:${mimeType};base64,${base64}`,
  parseDataUri: (url) => {
    const m = /^data:([^;]+);base64,(.*)$/.exec(url);
    return m ? { mimeType: m[1], base64: m[2] } : null;
  },
  fetchImageAsBase64: async () => null,
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");

function claudeTools(n) {
  return Array.from({ length: n }, (_, i) => ({
    name: `tool_${i}`,
    description: `Description ${i}`,
    input_schema: { type: "object", properties: { x: { type: "string" } } },
  }));
}

function okResponse() {
  return {
    response: new Response(
      JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
    url: "https://opencode.ai/zen/v1/chat/completions",
    headers: {},
    transformedBody: null,
  };
}

// A long conversation is what flips preserveRequestInput on for every client,
// not just Claude Code (chatCore.js: >=100k estimated tokens preserves input).
function longMessages() {
  const filler = "x ".repeat(2000);
  return Array.from({ length: 60 }, (_, i) => ({ role: "user", content: `q${i} ${filler}` }));
}

describe("tool cap vs preserved input", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    executeMock.mockResolvedValue(okResponse());
  });

  it("caps tools instead of refusing when a preserved-input request exceeds maxTools", async () => {
    const body = {
      model: "opencode-go/deepseek-v4.1-flash",
      stream: false,
      max_tokens: 100,
      messages: longMessages(),
      tools: claudeTools(156),
    };

    const result = await handleChatCore({
      body,
      modelInfo: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      credentials: { apiKey: "test-key" },
      connectionId: "test-conn",
      sourceFormatOverride: "claude",
      clientRawRequest: {
        endpoint: "/v1/messages",
        body,
        headers: { "user-agent": "claude-cli/2.0.1", "anthropic-version": "2023-06-01" },
      },
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });

    expect(result.localValidationError).toBeUndefined();
    expect(executeMock).toHaveBeenCalledTimes(1);
    const upstreamTools = executeMock.mock.calls[0][0].body.tools;
    // opencode declares no tool cap any more (upstream takes 1200+), so all
    // 156 tools reach the provider instead of being silently truncated.
    expect(upstreamTools).toHaveLength(156);
  });

  it("leaves tools untouched when the request is already under the cap", async () => {
    const body = {
      model: "opencode-go/deepseek-v4.1-flash",
      stream: false,
      max_tokens: 100,
      messages: longMessages(),
      tools: claudeTools(12),
    };

    const result = await handleChatCore({
      body,
      modelInfo: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      credentials: { apiKey: "test-key" },
      connectionId: "test-conn",
      sourceFormatOverride: "claude",
      clientRawRequest: {
        endpoint: "/v1/messages",
        body,
        headers: { "user-agent": "claude-cli/2.0.1", "anthropic-version": "2023-06-01" },
      },
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });

    expect(result.localValidationError).toBeUndefined();
    expect(executeMock.mock.calls[0][0].body.tools).toHaveLength(12);
  });
});
