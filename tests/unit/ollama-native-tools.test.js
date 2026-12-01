import { describe, it, expect } from "vitest";
import { ollamaToOpenAIResponse } from "../../open-sse/translator/response/ollama-to-openai.js";
import { openaiToOllamaRequest } from "../../open-sse/translator/request/openai-to-ollama.js";

describe("ollama native tool calls", () => {
  it("numbers tool calls per stream, not per chunk", () => {
    const state = {};
    const chunk = (name) => ({ model: "m", done: false, message: { role: "assistant", content: "", tool_calls: [{ function: { index: 0, name, arguments: {} } }] } });
    const a = ollamaToOpenAIResponse(chunk("f"), state).choices[0].delta.tool_calls[0];
    const b = ollamaToOpenAIResponse(chunk("g"), state).choices[0].delta.tool_calls[0];
    expect([a.index, b.index]).toEqual([0, 1]);
    expect(a.id).not.toBe(b.id);
  });

  it("keeps an empty tool result so its call is not orphaned, and indexes history calls by position", () => {
    const out = openaiToOllamaRequest("m", {
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: "", tool_calls: [
          { id: "c1", type: "function", function: { name: "f", arguments: "{}" } },
          { id: "c2", type: "function", function: { name: "g", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: "" },
        { role: "tool", tool_call_id: "c2", content: "ok" },
      ],
    }, true);
    const tools = out.messages.filter((m) => m.role === "tool");
    expect(tools.map((m) => m.tool_name)).toEqual(["f", "g"]);
    expect(tools[0].content).toBe("(no output)");
    expect(out.messages.find((m) => m.tool_calls).tool_calls.map((t) => t.function.index)).toEqual([0, 1]);
  });
});
