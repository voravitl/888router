import { describe, it, expect } from "vitest";
import { stripSyntheticClaudeSignatures } from "../../open-sse/translator/formats/claude.js";
import { DEFAULT_THINKING_CLAUDE_SIGNATURE } from "../../open-sse/config/defaultThinkingSignature.js";

// Live 2026-11-30: a conversation whose earlier turns ran on ollama/opencode-go
// carried `reasoning_content` as a thinking block; openai-to-claude stamped
// `signature: "reasoning"` on it, and Anthropic answered
//   400 messages.1.content.0: Invalid `signature` in `thinking` block
// The strip guard only knew the two router constants, so the fake survived.
describe("stripSyntheticClaudeSignatures — fake signatures from non-Anthropic turns", () => {
  it("drops foreign reasoning whether it carries the old 'reasoning' literal or no signature at all", () => {
    const body = {
      messages: [
        { role: "user", content: [{ type: "text", text: "hi" }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "let me think", signature: "reasoning" },
            { type: "thinking", thinking: "unsigned reasoning" },
            { type: "text", text: "ok" },
          ],
        },
        { role: "user", content: [{ type: "text", text: "again" }] },
      ],
    };

    stripSyntheticClaudeSignatures(body);

    const assistant = body.messages.find((m) => m.role === "assistant");
    expect(assistant.content.some((b) => b.type === "thinking")).toBe(false);
    // The turn survives — only the unusable block is dropped.
    expect(assistant.content.some((b) => b.type === "text")).toBe(true);
  });

  it("drops the router's own placeholder constants", () => {
    const body = {
      messages: [
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "x", signature: DEFAULT_THINKING_CLAUDE_SIGNATURE },
            { type: "redacted_thinking", data: "x", signature: DEFAULT_THINKING_CLAUDE_SIGNATURE },
            { type: "text", text: "keep" },
          ],
        },
      ],
    };

    stripSyntheticClaudeSignatures(body);
    expect(body.messages[0].content).toEqual([{ type: "text", text: "keep" }]);
  });

  it("leaves an opaque signature alone — only known-bad literals are dropped", () => {
    const body = {
      messages: [
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "authentic reasoning", signature: "real-or-opaque-claude-sig" },
            { type: "text", text: "keep this text too" },
          ],
        },
      ],
    };

    stripSyntheticClaudeSignatures(body);
    expect(body.messages[0].content[0].signature).toBe("real-or-opaque-claude-sig");
  });

  it("keeps a redacted_thinking block that carries no signature", () => {
    const body = {
      messages: [
        { role: "assistant", content: [{ type: "redacted_thinking", data: "cmVkYWN0ZWQ=" }] },
      ],
    };
    stripSyntheticClaudeSignatures(body);
    expect(body.messages[0].content).toEqual([{ type: "redacted_thinking", data: "cmVkYWN0ZWQ=" }]);
  });
});
