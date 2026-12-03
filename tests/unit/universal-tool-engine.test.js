import { describe, it, expect } from "vitest";
import { shouldInjectUniversalToolPrompt, injectUniversalToolPrompt, stripPrivateToolFields, resolveUniversalToolsMode, universalToolsLockedByEnv } from "../../open-sse/translator/concerns/universalToolPrompt.js";
import { adaptHistoryForUniversalTools } from "../../open-sse/translator/concerns/historyAdapter.js";
import { parseUniversalToolCalls } from "../../open-sse/translator/concerns/universalToolParser.js";
import { repairAndParseJson } from "../../open-sse/translator/concerns/jsonAutoRepair.js";
import { createStreamToolShimTransformStream } from "../../open-sse/transformer/streamToolShim.js";
import { createComboStreamGuard } from "../../open-sse/services/comboStreamGuard.js";
import { stripContextSuffix, parseModel } from "../../open-sse/services/model.js";
import { handleNonStreamingResponse } from "../../open-sse/handlers/chatCore/nonStreamingHandler.js";
import { handleForcedSSEToJson } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";
import { prepareClaudeRequest } from "../../open-sse/translator/formats/claude.js";

describe("Universal Tool Call & MCP Engine", () => {
  it("shouldInjectUniversalToolPrompt detects non-tool models or denylisted models", () => {
    const body = {
      tools: [{ function: { name: "run_command" } }]
    };

    // Native model (Claude 3.5 Sonnet) should NOT inject
    const nativeRes = shouldInjectUniversalToolPrompt(body, { model: "claude-3-5-sonnet", provider: "anthropic", capabilities: { tools: true } });
    expect(nativeRes).toBe(false);

    // Ollama with native tools must NOT go through the text shim (it garbles tool calls)
    const openRes = shouldInjectUniversalToolPrompt(body, { model: "deepseek-v4.1-flash:1017", provider: "ollama", capabilities: { tools: true } });
    expect(openRes).toBe(false);

    // OpenCode Zen -free models & big-pickle serve native delta.tool_calls -> must NOT go through the text shim
    expect(shouldInjectUniversalToolPrompt(body, { model: "deepseek-v4.1-flash-free", provider: "opencode", capabilities: { tools: true } })).toBe(false);
    expect(shouldInjectUniversalToolPrompt(body, { model: "hy4-flash-free", provider: "opencode", capabilities: { tools: true } })).toBe(false);
    expect(shouldInjectUniversalToolPrompt(body, { model: "big-pickle", provider: "opencode", capabilities: { tools: true } })).toBe(false);
    expect(shouldInjectUniversalToolPrompt(body, { model: "some-model-free", provider: "opencode" })).toBe(false);

    // Explicit exact denylist & capabilities.tools === false on -free models STILL inject the shim
    expect(shouldInjectUniversalToolPrompt(body, { model: "jev-1.13-free", provider: "opencode", capabilities: { tools: false } })).toBe(true);
    expect(shouldInjectUniversalToolPrompt(body, { model: "some-model-free", provider: "opencode", capabilities: { tools: false } })).toBe(true);

    // Model with explicit capabilities.tools === false should inject
    const noToolRes = shouldInjectUniversalToolPrompt(body, { model: "custom-model", provider: "custom", capabilities: { tools: false } });
    expect(noToolRes).toBe(true);

    // DeepSeek R1 Distill model should inject
    const r1DistillRes = shouldInjectUniversalToolPrompt(body, { model: "deepseek-r1-distill-qwen-32b", provider: "openrouter", capabilities: { tools: true } });
    expect(r1DistillRes).toBe(true);
  });

  it("injectUniversalToolPrompt escapes XML characters, supports top-level body.system, and strips native tools parameter", () => {
    const body = {
      system: "You are a helpful assistant",
      tools: [
        {
          function: {
            name: "run<script>",
            description: "Run & test <evil>",
            parameters: { type: "object", properties: { cmd: { type: "string" } } }
          }
        }
      ],
      messages: [{ role: "user", content: "Hello" }]
    };

    injectUniversalToolPrompt(body);

    expect(body.system).toContain("You are a helpful assistant");
    expect(body.system).toContain("&lt;script&gt;");
    expect(body.system).toContain("Run &amp; test &lt;evil&gt;");

    // Native tools parameter must be stripped from body
    expect(body.tools).toBeUndefined();
    expect(body._universalToolPromptInjected).toBe(true);
  });

  it("stripPrivateToolFields removes internal metadata fields before upstream dispatch", () => {
    const body = {
      model: "test",
      _universalToolPromptInjected: true,
      _declaredTools: [{ name: "foo" }]
    };

    const stripped = stripPrivateToolFields(body);

    expect(stripped._universalToolPromptInjected).toBeUndefined();
    expect(stripped._declaredTools).toBeUndefined();
    expect(stripped.model).toBe("test");
  });

  it("adaptHistoryForUniversalTools translates role:tool and Anthropic tool_use to taught prose", () => {
    const body = {
      messages: [
        { role: "assistant", tool_calls: [{ id: "call_1", function: { name: "run_command", arguments: '{"CommandLine":"ls"}' } }] },
        { role: "tool", tool_call_id: "call_1", content: "file1.txt\nfile2.txt" },
        { role: "assistant", content: [{ type: "tool_use", id: "call_2", name: "read_file", input: { path: "a.txt" } }] }
      ]
    };

    adaptHistoryForUniversalTools(body);

    expect(body.messages[1].role).toBe("user");
    expect(body.messages[1].content).toContain("Tool Output [run_command]:\nfile1.txt\nfile2.txt");
    expect(body.messages[2].content).toContain('<tool_call>');
    expect(body.messages[2].content).toContain('read_file');
  });

  it("repairAndParseJson auto-fixes trailing commas and single quotes", () => {
    const malformed1 = `{"name": "run_command", "arguments": {"CommandLine": "ls",},}`;
    const parsed1 = repairAndParseJson(malformed1);
    expect(parsed1).toEqual({ name: "run_command", arguments: { CommandLine: "ls" } });

    const malformed2 = `{'name': 'run_command'}`;
    const parsed2 = repairAndParseJson(malformed2);
    expect(parsed2).toEqual({ name: "run_command" });
  });

  it("parseUniversalToolCalls parses XML <tool_call> tags and strips un-declared or malformed tool XML tags", () => {
    const declaredNames = new Set(["run_command"]);
    const rawText = `Here is the command execution:\n<tool_call>\n{"name": "run_command", "arguments": {"CommandLine": "git status"}}\n</tool_call>`;

    const result = parseUniversalToolCalls(rawText, declaredNames);
    expect(result.hasToolCalls).toBe(true);
    expect(result.toolCalls.length).toBe(1);
    expect(result.toolCalls[0].function.name).toBe("run_command");
    expect(result.toolCalls[0].function.arguments).toContain("git status");

    // Strict Schema Name Matching: reject un-declared tool names and strip tag from text
    const falseText = `<tool_call>\n{"name": "malicious_tool", "arguments": {}}\n</tool_call>`;
    const falseResult = parseUniversalToolCalls(falseText, declaredNames);
    expect(falseResult.hasToolCalls).toBe(false);
    expect(falseResult.text).not.toContain("<tool_call>");

    // Malformed JSON inside <tool_call> tag should also be stripped
    const malformedText = `<tool_call>\n{invalid json}\n</tool_call>`;
    const malformedResult = parseUniversalToolCalls(malformedText, declaredNames);
    expect(malformedResult.hasToolCalls).toBe(false);
    expect(malformedResult.text).not.toContain("<tool_call>");
  });

  it("stripContextSuffix and parseModel remove [1m]/[128k] suffixes cleanly", () => {
    expect(stripContextSuffix("oc/deepseek-v4-flash-free[1m]")).toBe("oc/deepseek-v4-flash-free");
    expect(stripContextSuffix("claude-sonnet-4[128k]")).toBe("claude-sonnet-4");

    const parsed = parseModel("oc/deepseek-v4-flash-free[1m]");
    expect(parsed.provider).toBe("opencode");
    expect(parsed.model).toBe("deepseek-v4-flash-free");
  });

  it("createStreamToolShimTransformStream drains buffer on flush and supports Claude SSE format", async () => {
    const shim = createStreamToolShimTransformStream([{ name: "test_tool" }], "claude");
    const writer = shim.writable.getWriter();
    const readPromise = new Response(shim.readable).text();

    await writer.write(new TextEncoder().encode(`event: message_start\ndata: {"type":"message_start"}\n\n`));
    await writer.write(new TextEncoder().encode(`data: {"content":"Hello <tool_call>{\\"name\\":\\"test_tool\\",\\"arguments\\":{}}</tool_call>"}`));
    await writer.close();

    const outputText = await readPromise;
    expect(outputText).toContain("message_start");
    expect(outputText).toContain("content_block_start");
    expect(outputText).toContain("test_tool");
    expect(outputText).toContain("message_stop");
  });

  it("createStreamToolShimTransformStream handles partial <tool_call> tag split across SSE chunks", async () => {
    const shim = createStreamToolShimTransformStream([{ name: "split_tool" }], "openai");
    const writer = shim.writable.getWriter();
    const readPromise = new Response(shim.readable).text();

    await writer.write(new TextEncoder().encode(`data: {"choices":[{"delta":{"content":"Hi <to"}}]}\n\n`));
    await writer.write(new TextEncoder().encode(`data: {"choices":[{"delta":{"content":"ol_call>{\\"name\\":\\"split_tool\\",\\"arguments\\":{}}</tool_call>"}}]}\n\n`));
    await writer.close();

    const outputText = await readPromise;
    expect(outputText).toContain("split_tool");
    expect(outputText).toContain("tool_calls");
  });

  it("createStreamToolShimTransformStream deduplicates content_block_stop for multi-tool Claude streams", async () => {
    const shim = createStreamToolShimTransformStream([{ name: "toolA" }, { name: "toolB" }], "claude");
    const writer = shim.writable.getWriter();
    const readPromise = new Response(shim.readable).text();

    const multiToolXml = `<tool_call>\n{"name":"toolA","arguments":{}}\n</tool_call>\n<tool_call>\n{"name":"toolB","arguments":{}}\n</tool_call>`;
    await writer.write(new TextEncoder().encode(`data: {"content":${JSON.stringify(multiToolXml)}}`));
    await writer.close();

    const outputText = await readPromise;
    // content_block_stop for index 0 text block must appear ONCE
    const stopMatches = outputText.match(/"type":"content_block_stop","index":0/g) || [];
    expect(stopMatches.length).toBe(1);
    expect(outputText).toContain("toolA");
    expect(outputText).toContain("toolB");

    // message_delta with stop_reason: tool_use must appear ONCE
    const deltaMatches = outputText.match(/"stop_reason":"tool_use"/g) || [];
    expect(deltaMatches.length).toBe(1);
  });

  it("createStreamToolShimTransformStream emits terminal events once at stream end for sequential multi-tool chunks", async () => {
    const shim = createStreamToolShimTransformStream([{ name: "toolA" }, { name: "toolB" }], "openai");
    const writer = shim.writable.getWriter();
    const readPromise = new Response(shim.readable).text();

    // Chunk 1: toolA
    await writer.write(new TextEncoder().encode(`data: {"choices":[{"delta":{"content":"<tool_call>{\\"name\\":\\"toolA\\",\\"arguments\\":{}}</tool_call>"}}]}\n\n`));
    // Chunk 2: toolB
    await writer.write(new TextEncoder().encode(`data: {"choices":[{"delta":{"content":"<tool_call>{\\"name\\":\\"toolB\\",\\"arguments\\":{}}</tool_call>"}}]}\n\n`));
    await writer.close();

    const outputText = await readPromise;
    expect(outputText).toContain("toolA");
    expect(outputText).toContain("toolB");
    
    // finish_reason: tool_calls must appear ONCE at stream completion
    const finishMatches = outputText.match(/"finish_reason":"tool_calls"/g) || [];
    expect(finishMatches.length).toBe(1);
  });

  it("createStreamToolShimTransformStream preserves residual partial toolB tag when toolA finishes in chunk 1", async () => {
    const shim = createStreamToolShimTransformStream([{ name: "toolA" }, { name: "toolB" }], "openai");
    const writer = shim.writable.getWriter();
    const readPromise = new Response(shim.readable).text();

    // Chunk 1: complete toolA + partial toolB tag
    await writer.write(new TextEncoder().encode(`data: {"choices":[{"delta":{"content":"<tool_call>{\\"name\\":\\"toolA\\",\\"arguments\\":{}}</tool_call><tool_call>{\\"name\\":\\"too"}}]}\n\n`));
    // Chunk 2: remainder of toolB
    await writer.write(new TextEncoder().encode(`data: {"choices":[{"delta":{"content":"lB\\",\\"arguments\\":{}}</tool_call>"}}]}\n\n`));
    await writer.close();

    const outputText = await readPromise;
    expect(outputText).toContain("toolA");
    expect(outputText).toContain("toolB");
  });

  it("createStreamToolShimTransformStream suppresses upstream finish_reason:stop and emits tool_calls BEFORE data: [DONE]", async () => {
    const shim = createStreamToolShimTransformStream([{ name: "test_tool" }], "openai");
    const writer = shim.writable.getWriter();
    const readPromise = new Response(shim.readable).text();

    await writer.write(new TextEncoder().encode(`data: {"choices":[{"delta":{"content":"<tool_call>{\\"name\\":\\"test_tool\\",\\"arguments\\":{}}</tool_call>"}}]}\n\n`));
    await writer.write(new TextEncoder().encode(`data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n`));
    await writer.write(new TextEncoder().encode(`data: [DONE]\n\n`));
    await writer.close();

    const outputText = await readPromise;
    expect(outputText).not.toContain('"finish_reason":"stop"');

    const toolCallIdx = outputText.indexOf('"finish_reason":"tool_calls"');
    const doneIdx = outputText.indexOf('data: [DONE]');
    expect(toolCallIdx).toBeGreaterThan(-1);
    expect(doneIdx).toBeGreaterThan(-1);
    expect(toolCallIdx).toBeLessThan(doneIdx);
  });

  it("createStreamToolShimTransformStream strips un-declared tool call tags from stream output", async () => {
    const shim = createStreamToolShimTransformStream([{ name: "declared_tool" }], "openai");
    const writer = shim.writable.getWriter();
    const readPromise = new Response(shim.readable).text();

    await writer.write(new TextEncoder().encode(`data: {"choices":[{"delta":{"content":"<tool_call>{\\"name\\":\\"undeclared_tool\\",\\"arguments\\":{}}</tool_call>"}}]}\n\n`));
    await writer.close();

    const outputText = await readPromise;
    expect(outputText).not.toContain("<tool_call>");
    expect(outputText).not.toContain("undeclared_tool");
  });

  it("handleNonStreamingResponse strips undeclared tool call tags in Claude non-streaming responses", async () => {
    const claudeResp = {
      type: "message",
      content: [{ type: "text", text: "Hello <tool_call>{\"name\":\"evil\"}</tool_call> world" }],
      stop_reason: "end_turn"
    };

    const mockReqConfig = {
      body: { _universalToolPromptInjected: true, _declaredTools: [{ name: "valid_tool" }] },
      sourceFormat: "claude",
      targetFormat: "claude",
      executor: {},
      providerResponse: { ok: true, status: 200, headers: { get: () => "application/json" }, json: async () => claudeResp },
      reqLogger: { logProviderResponse: () => {}, logConvertedResponse: () => {} },
      trackDone: () => {},
      appendLog: () => {}
    };

    const res = await handleNonStreamingResponse(mockReqConfig);
    const bodyJson = await res.response.json();
    expect(bodyJson.content[0].text).not.toContain("<tool_call>");
    expect(bodyJson.content[0].text).toContain("Hello  world");
  });

  it("handleForcedSSEToJson parses universal tool calls and strips undeclared tags", async () => {
    const sseContent = `data: {"choices":[{"delta":{"content":"Hello <tool_call>{\\"name\\":\\"run_command\\",\\"arguments\\":{\\"CommandLine\\":\\"ls\\"}}</tool_call>"}}]}\n\ndata: [DONE]\n\n`;
    const mockReqConfig = {
      providerResponse: {
        headers: { get: () => "text/event-stream" },
        text: async () => sseContent
      },
      sourceFormat: "openai",
      provider: "openrouter",
      model: "qwen",
      body: { _universalToolPromptInjected: true, _declaredTools: [{ name: "run_command" }] },
      stream: false,
      trackDone: () => {},
      appendLog: () => {}
    };

    const res = await handleForcedSSEToJson(mockReqConfig);
    const bodyJson = await res.response.json();
    expect(bodyJson.choices[0].finish_reason).toBe("tool_calls");
    expect(bodyJson.choices[0].message.tool_calls[0].function.name).toBe("run_command");
  });

  it("createStreamToolShimTransformStream emits terminal event if stream ends inside un-closed tool tag", async () => {
    const shim = createStreamToolShimTransformStream([{ name: "toolA" }], "openai");
    const writer = shim.writable.getWriter();
    const readPromise = new Response(shim.readable).text();

    // Stream ends mid-tag without closing </tool_call>
    await writer.write(new TextEncoder().encode(`data: {"choices":[{"delta":{"content":"<tool_call>{\\"name\\":\\"toolA\\""}}]}\n\n`));
    await writer.close();

    const outputText = await readPromise;
    expect(outputText).toContain("data: [DONE]");
    expect(outputText).toContain("<tool_call>");
  });

  it("prepareClaudeRequest normalizes system array blocks so every item strictly has type text", () => {
    const body = {
      model: "claude-3-5-sonnet-latest",
      system: ["Raw system string 1", { text: "Raw system object 2" }],
      messages: [{ role: "user", content: ["Hello", { type: "text", text: "World" }] }]
    };

    prepareClaudeRequest(body, "claude");

    expect(Array.isArray(body.system)).toBe(true);
    for (const sys of body.system) {
      expect(sys.type).toBe("text");
      expect(typeof sys.text).toBe("string");
    }
  });

  it("prepareClaudeRequest normalizes tool_result contents and un-typed message objects", () => {
    const body = {
      model: "claude-3-5-sonnet-latest",
      system: { text: "Single system object" },
      messages: [
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call_123",
              content: ["String in tool result array", { text: "Untyped object in tool result" }, { customField: "customVal" }]
            },
            { content: "Untyped user block" }
          ]
        }
      ]
    };

    prepareClaudeRequest(body, "claude");

    expect(body.system[0].type).toBe("text");
    expect(body.system[0].text).toBe("Single system object");

    const toolResultBlock = body.messages[0].content[0];
    expect(toolResultBlock.type).toBe("tool_result");
    expect(Array.isArray(toolResultBlock.content)).toBe(true);
    for (const item of toolResultBlock.content) {
      expect(item.type).toBe("text");
      expect(typeof item.text).toBe("string");
    }

    const userBlock = body.messages[0].content[1];
    expect(userBlock.type).toBe("text");
    expect(userBlock.text).toBe("Untyped user block");
    expect(userBlock.content).toBeUndefined();
  });

  it("prepareClaudeRequest strictly normalizes edge case content blocks and strips stray content fields", () => {
    const body = {
      model: "claude-3-5-sonnet-latest",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "valid text", content: "stray content field" },
            { type: "text", content: "content only no text field" },
            { type: "unknown_custom_block", data: "xyz" },
            { text: "only text field no type" }
          ]
        },
        {
          role: "user",
          content: { type: "text", text: "single object content", content: "stray" }
        }
      ]
    };

    prepareClaudeRequest(body, "claude");

    const blocksMsg1 = body.messages[0].content;
    expect(blocksMsg1.length).toBe(5);

    // Block 0: stray content field removed
    expect(blocksMsg1[0].type).toBe("text");
    expect(blocksMsg1[0].text).toBe("valid text");
    expect(blocksMsg1[0].content).toBeUndefined();

    // Block 1: content converted to text and stray content field removed
    expect(blocksMsg1[1].type).toBe("text");
    expect(blocksMsg1[1].text).toBe("content only no text field");
    expect(blocksMsg1[1].content).toBeUndefined();

    // Block 2: unknown custom block converted to text block
    expect(blocksMsg1[2].type).toBe("text");
    expect(typeof blocksMsg1[2].text).toBe("string");
    expect(blocksMsg1[2].content).toBeUndefined();

    // Block 3: text only converted to text block
    expect(blocksMsg1[3].type).toBe("text");
    expect(blocksMsg1[3].text).toBe("only text field no type");

    // Block 4 (from merged adjacent user message): single object normalized to valid text block
    expect(blocksMsg1[4].type).toBe("text");
    expect(blocksMsg1[4].text).toBe("single object content");
    expect(blocksMsg1[4].content).toBeUndefined();
  });

  it("parseUniversalToolCalls parses tool calls with DeepSeek DSML closing tags </｜｜DSML｜｜>", () => {
    const rawDsmlText = `<tool_call>\n {"name": "terminal", "arguments": {"command":"cd /Users/voravit.l/888router && git status"}}\n </｜｜DSML｜｜>`;

    const parsed = parseUniversalToolCalls(rawDsmlText, new Set(["terminal"]));
    expect(parsed.hasToolCalls).toBe(true);
    expect(parsed.toolCalls.length).toBe(1);
    expect(parsed.toolCalls[0].function.name).toBe("terminal");
    expect(JSON.parse(parsed.toolCalls[0].function.arguments).command).toContain("git status");
    expect(parsed.text).toBeNull();
  });

  it("parses native DeepSeek DSML invoke blocks (fullwidth bar namespace, no <tool_call> wrapper)", () => {
    const NS = "\uFF5C\uFF5CDSML\uFF5C\uFF5C";
    const O = `<${NS}`;
    const C = `</${NS}`;
    const raw = `${O}tool_calls>\n${O}invoke name="terminal">\n${O}parameter name="command" string="true">ls -la /tmp</${NS}parameter>\n${O}parameter name="timeout" string="false">30</${NS}parameter>\n${C}invoke>\n${C}tool_calls>`;

    const parsed = parseUniversalToolCalls(raw, new Set(["terminal"]));
    expect(parsed.hasToolCalls).toBe(true);
    expect(parsed.toolCalls.length).toBe(1);
    expect(parsed.toolCalls[0].function.name).toBe("terminal");
    const args = JSON.parse(parsed.toolCalls[0].function.arguments);
    expect(args.command).toBe("ls -la /tmp");
    // string="false" means the body is JSON, so it must land as a number
    expect(args.timeout).toBe(30);
    expect(parsed.text).toBeNull();
  });

  it("keeps prose before a DSML invoke and drops undeclared tools", () => {
    const NS = "\uFF5C\uFF5CDSML\uFF5C\uFF5C";
    const O = `<${NS}`;
    const C = `</${NS}`;
    const prose = `จะรันคำสั่งให้นะ\n${O}invoke name="bash">${O}parameter name="command" string="true">echo hi</${NS}parameter>${C}invoke>`;
    const proseParsed = parseUniversalToolCalls(prose, new Set(["bash"]));
    expect(proseParsed.hasToolCalls).toBe(true);
    expect(proseParsed.text).toBe("จะรันคำสั่งให้นะ");

    const undeclared = `${O}invoke name="nope">${O}parameter name="x" string="true">1</${NS}parameter>${C}invoke>`;
    const rej = parseUniversalToolCalls(undeclared, new Set(["bash"]));
    expect(rej.hasToolCalls).toBe(false);
    expect(rej.text).not.toContain("｜DSML｜");
  });
});

describe("resolveUniversalToolsMode precedence", () => {
  const envKey = "UNIVERSAL_TOOLS_MODE";
  const prior = process.env[envKey];

  afterEach(() => {
    if (prior === undefined) delete process.env[envKey];
    else process.env[envKey] = prior;
  });

  it("env off forces off even when DB mode is auto", () => {
    process.env[envKey] = "off";
    expect(resolveUniversalToolsMode("auto")).toBe("off");
    expect(universalToolsLockedByEnv()).toBe(true);
  });

  it("env OFF (uppercase) is normalized and forces off", () => {
    process.env[envKey] = "OFF";
    expect(resolveUniversalToolsMode("auto")).toBe("off");
  });

  it("env set to non-off coerces to auto and locks", () => {
    process.env[envKey] = "auto";
    expect(resolveUniversalToolsMode("off")).toBe("auto");
    expect(universalToolsLockedByEnv()).toBe(true);
  });

  it("no env: DB mode rules", () => {
    delete process.env[envKey];
    expect(resolveUniversalToolsMode("off")).toBe("off");
    expect(resolveUniversalToolsMode("auto")).toBe("auto");
    expect(resolveUniversalToolsMode(undefined)).toBe("auto");
    expect(universalToolsLockedByEnv()).toBe(false);
  });

  it("shouldInjectUniversalToolPrompt respects env off kill-switch", () => {
    const body = { tools: [{ function: { name: "run_command" } }] };
    process.env[envKey] = "off";
    // Even with auto mode and a non-tool provider (would normally inject),
    // the env kill-switch must force OFF.
    expect(shouldInjectUniversalToolPrompt(body, { model: "qwen2.5", provider: "ollama", capabilities: { tools: true } }, { universalToolsMode: "auto" })).toBe(false);
  });

  it("streams a DSML block with two invokes as two tool calls with distinct ids and no leaked tags", async () => {
    const NS = "\uFF5C\uFF5CDSML\uFF5C\uFF5C";
    const text = `a<${NS}tool_calls><${NS}invoke name="shell"><${NS}parameter name="command" string="true">ls</${NS}parameter></${NS}invoke>`
      + `<${NS}invoke name="shell"><${NS}parameter name="command" string="true">pwd</${NS}parameter></${NS}invoke></${NS}tool_calls>`;
    const run = async () => {
      const shim = createStreamToolShimTransformStream([{ name: "shell" }], "openai");
      const writer = shim.writable.getWriter();
      const readPromise = new Response(shim.readable).text();
      // 3-char chunks so the parser sees "</…parameter>" long before the block is whole
      for (let i = 0; i < text.length; i += 3) {
        await writer.write(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(i, i + 3) } }] })}\n\n`));
      }
      await writer.close();
      return readPromise;
    };
    const out = await run();
    const ids = [...out.matchAll(/"id":"(call_[^"]+)"/g)].map((m) => m[1]);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(out).not.toContain("DSML");
    // ids must also differ across responses: clients reject a reused id ("Duplicate tool input start")
    const ids2 = [...(await run()).matchAll(/"id":"(call_[^"]+)"/g)].map((m) => m[1]);
    expect(ids2.some((id) => ids.includes(id))).toBe(false);
  });

  it("parses DSML invokes at stream end when the <…tool_calls> wrapper is never closed", async () => {
    const NS = "\uFF5C\uFF5CDSML\uFF5C\uFF5C";
    const text = `<${NS}tool_calls><${NS}invoke name="shell"><${NS}parameter name="command" string="true">ls</${NS}parameter></${NS}invoke>`;
    const shim = createStreamToolShimTransformStream([{ name: "shell" }], "openai");
    const writer = shim.writable.getWriter();
    const readPromise = new Response(shim.readable).text();
    await writer.write(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`));
    await writer.close();
    const out = await readPromise;
    expect(out).toContain('"name":"shell"');
    expect(out).toContain('"finish_reason":"tool_calls"');
    expect(out).not.toContain("DSML");
  });

  it("rescues a <tool_call> whose JSON the model ended with a stray closing tag, but not plain truncation", async () => {
    const stream = async (text) => {
      const shim = createStreamToolShimTransformStream([{ name: "shell" }], "openai");
      const writer = shim.writable.getWriter();
      const readPromise = new Response(shim.readable).text();
      for (let i = 0; i < text.length; i += 4) {
        await writer.write(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(i, i + 4) } }] })}\n\n`));
      }
      await writer.close();
      return readPromise;
    };
    // live deepseek-v4.1-flash output: unterminated JSON, closed by a junk tag, no </tool_call>
    const out = await stream(`<tool_call>\n{"name": "shell", "arguments": {"command":"ls ~/x 2>/dev/null\n</rfl:parameter>`);
    expect(out).toContain('"name":"shell"');
    expect(out).toContain(JSON.stringify(JSON.stringify({ command: "ls ~/x 2>/dev/null" })).slice(1, -1));
    expect(out).not.toContain("rfl:parameter");
    // merely cut off: never complete the command, pass it through as text
    const cut = await stream(`<tool_call>{"name":"shell","arguments":{"command":"rm -rf /`);
    expect(cut).not.toContain('"tool_calls"');
    // a closer that may be real command text (inline, or not parameter-like) is never stripped
    for (const body of ['{"name":"shell","arguments":{"command":"cat a; echo </b>', '{"name":"shell","arguments":{"command":["ls","-la</p>', '{"name":"shell","arguments":{"command":"x\\n</T>', '{"name":"shell","arguments":{"command":"cat > a.xml <<EOF\n<a:b>\n</a:b>']) {
      expect(parseUniversalToolCalls(`<tool_call>${body}</tool_call>`, new Set(["shell"])).toolCalls).toHaveLength(0);
    }
  });

  it("emits fallback diagnostic text instead of 0 bytes when stream has only malformed or undeclared <tool_call>", async () => {
    const runThroughShimAndGuard = async (chunks, format = "openai", tools = [{ name: "declared_tool" }]) => {
      const shim = createStreamToolShimTransformStream(tools, format);
      const writer = shim.writable.getWriter();
      const readPromise = new Response(shim.readable).text();
      for (const chunk of chunks) {
        await writer.write(new TextEncoder().encode(chunk));
      }
      await writer.close();
      const outputText = await readPromise;

      const guard = createComboStreamGuard();
      guard.feed(new TextEncoder().encode(outputText));
      guard.feedEnd();
      return { outputText, guard };
    };

    // 1. OpenAI SSE with only malformed <tool_call> JSON + finish_reason: "stop" + [DONE]
    const malformed = await runThroughShimAndGuard([
      `data: ${JSON.stringify({ choices: [{ delta: { content: "<tool_call>{bad json}</tool_call>" } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
      `data: [DONE]\n\n`,
    ]);
    expect(malformed.guard.isEmpty()).toBe(false);
    expect(malformed.outputText).not.toContain("<tool_call>");
    expect(malformed.outputText).toContain("data: [DONE]");

    // 2. OpenAI SSE with only undeclared tool name
    const undeclared = await runThroughShimAndGuard([
      `data: ${JSON.stringify({ choices: [{ delta: { content: '<tool_call>{"name":"undeclared_tool","arguments":{}}</tool_call>' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
      `data: [DONE]\n\n`,
    ]);
    expect(undeclared.guard.isEmpty()).toBe(false);
    expect(undeclared.outputText).not.toContain("<tool_call>");
    expect(undeclared.outputText).not.toContain("undeclared_tool");

    // 3. Claude SSE with empty text block + malformed <tool_call> + content_block_stop
    const claudeMalformed = await runThroughShimAndGuard([
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", role: "assistant", content: [] } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "<tool_call>{bad}</tool_call>" } })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ], "claude");
    expect(claudeMalformed.guard.isEmpty()).toBe(false);
    expect(claudeMalformed.outputText).toContain("content_block_start");
    expect(claudeMalformed.outputText).toContain("content_block_delta");
    expect(claudeMalformed.outputText).toContain("content_block_stop");
    expect(claudeMalformed.outputText).not.toContain("<tool_call>");

    // 4. Malformed <tool_call> followed by real text should emit only real text
    const followedByText = await runThroughShimAndGuard([
      `data: ${JSON.stringify({ choices: [{ delta: { content: "<tool_call>{bad}</tool_call>" } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "Here is the real answer." } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
      `data: [DONE]\n\n`,
    ]);
    expect(followedByText.guard.isEmpty()).toBe(false);
    expect(followedByText.outputText).toContain("Here is the real answer.");
    expect(followedByText.outputText).not.toContain("[Tool call");
  });

  it("parses and strips </call_call>, single-bar </｜DSML｜ calls>, </｜DSML｜_call>, and single-bar DSML invokes without leaking markup", async () => {
    const streamText = async (rawText) => {
      const shim = createStreamToolShimTransformStream([{ name: "shell" }], "openai");
      const writer = shim.writable.getWriter();
      const readPromise = new Response(shim.readable).text();
      for (let i = 0; i < rawText.length; i += 3) {
        await writer.write(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: rawText.slice(i, i + 3) } }] })}\n\n`));
      }
      await writer.close();
      return readPromise;
    };

    // 1. Hallucinated </call_call> closer
    const callCallText = `<tool_call>\n{"name": "shell", "arguments": {"command":"echo ok"}}\n</call_call>`;
    const parsedCallCall = parseUniversalToolCalls(callCallText, new Set(["shell"]));
    expect(parsedCallCall.hasToolCalls).toBe(true);
    expect(parsedCallCall.toolCalls[0].function.name).toBe("shell");
    const streamedCallCall = await streamText(callCallText);
    expect(streamedCallCall).toContain('"name":"shell"');
    expect(streamedCallCall).not.toContain("call_call");

    // 2. Hybrid <tool_call> closed by single-bar </｜DSML｜_call> + trailing </｜DSML｜ calls>
    const hybridDsml = `<tool_call>\n{"name": "shell", "arguments": {"command":"echo ok"}}\n</\uFF5CDSML\uFF5C_call>\n</\uFF5CDSML\uFF5C calls>`;
    const parsedHybrid = parseUniversalToolCalls(hybridDsml, new Set(["shell"]));
    expect(parsedHybrid.hasToolCalls).toBe(true);
    expect(parsedHybrid.toolCalls[0].function.name).toBe("shell");
    expect(parsedHybrid.text).toBeNull();
    const streamedHybrid = await streamText(hybridDsml);
    expect(streamedHybrid).toContain('"name":"shell"');
    expect(streamedHybrid).not.toContain("DSML");

    // 3. Standalone stray </｜DSML｜\ncalls>\n before normal assistant prose
    const strayBeforeProse = `</\uFF5CDSML\uFF5C\ncalls>\n\nอ่านไอเดียครบแล้ว`;
    const streamedProse = await streamText(strayBeforeProse);
    const assembledText = streamedProse
      .split("\n")
      .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
      .map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content || "")
      .join("");
    expect(assembledText).toContain("อ่านไอเดียครบแล้ว");
    expect(streamedProse).not.toContain("DSML");
    expect(streamedProse).not.toContain("calls>");

    // 4. Single-bar native DSML invoke block with spaces
    const S = "\uFF5CDSML\uFF5C ";
    const singleBarInvoke = `<${S}calls><${S}invoke name="shell"><${S}parameter name="command" string="true">ls</${S}parameter></${S}invoke></${S}calls>`;
    const parsedSingle = parseUniversalToolCalls(singleBarInvoke, new Set(["shell"]));
    expect(parsedSingle.hasToolCalls).toBe(true);
    expect(parsedSingle.toolCalls[0].function.name).toBe("shell");
    const streamedSingle = await streamText(singleBarInvoke);
    expect(streamedSingle).toContain('"name":"shell"');
    expect(streamedSingle).not.toContain("DSML");
  });
});
