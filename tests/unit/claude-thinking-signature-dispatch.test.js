import { describe, it, expect, vi, beforeEach } from "vitest";

const { executeMock } = vi.hoisted(() => ({ executeMock: vi.fn() }));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: () => ({ noAuth: true, execute: executeMock }),
}));
vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(), logRawRequest: vi.fn(), logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(), logConvertedResponse: vi.fn(), logError: vi.fn(),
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
vi.mock("uuid", () => ({ v4: () => "00000000-0000-4000-8000-000000000000" }));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(), appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}), saveRequestUsage: vi.fn(async () => {}),
}));
vi.mock("../../open-sse/translator/concerns/image.js", () => ({
  encodeDataUri: (m, b) => `data:${m};base64,${b}`,
  parseDataUri: () => null,
  fetchImageAsBase64: async () => null,
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
const { DEFAULT_THINKING_CLAUDE_SIGNATURE } = await import(
  "../../open-sse/config/defaultThinkingSignature.js"
);

describe("fabricated thinking signature never reaches an Anthropic-shaped request", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    executeMock.mockResolvedValue({
      response: new Response(JSON.stringify({
        id: "msg_1", type: "message", role: "assistant",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } }),
      url: "https://api.anthropic.com/v1/messages",
      headers: {},
      transformedBody: null,
    });
  });

  it("strips it on an OpenAI-format request routed to anthropic (translated path)", async () => {
    const body = {
      model: "anthropic/claude-opus-5-5",
      max_tokens: 32,
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: "previous answer",
          reasoning_content: "reasoning carried from an ollama turn",
        },
        { role: "user", content: "say ok" },
      ],
    };

    await handleChatCore({
      body,
      modelInfo: { provider: "anthropic", model: "claude-opus-5-5" },
      credentials: { apiKey: "sk-ant-test" },
      connectionId: "test-conn",
      clientRawRequest: {
        endpoint: "/v1/chat/completions",
        body,
        headers: { "content-type": "application/json" },
      },
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });

    expect(executeMock).toHaveBeenCalledTimes(1);
    const sent = executeMock.mock.calls[0][0].body;
    const blocks = (sent.messages || []).flatMap((m) => (Array.isArray(m.content) ? m.content : []));
    const thinking = blocks.filter((b) => b.type === "thinking");
    // Any thinking block that survives must carry a real signature — never the
    // fabricated placeholder and never an empty one.
    for (const block of thinking) {
      expect(block.signature).toBeTruthy();
      expect(block.signature).not.toBe("reasoning");
      expect(block.signature).not.toBe(DEFAULT_THINKING_CLAUDE_SIGNATURE);
    }
  });
});
