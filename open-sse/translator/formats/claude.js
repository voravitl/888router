// Claude helper functions for translator
import { DEFAULT_THINKING_CLAUDE_SIGNATURE, DEFAULT_THINKING_GEMINI_SIGNATURE } from "../../config/defaultThinkingSignature.js";
import { ROLE, CLAUDE_BLOCK } from "../schema/index.js";
import { adjustMaxTokens } from "./maxTokens.js";
import { applyCloaking } from "../../utils/claudeCloaking.js";
import { resolveSessionId } from "../../utils/sessionManager.js";
import { isValidClaudeSignature } from "../../utils/claudeSignature.js";
import { PROVIDERS } from "../../providers/index.js";
import { getCapabilitiesForModel } from "../../providers/capabilities.js";
import { DEFAULT_MAX_TOKENS } from "../../config/runtimeConfig.js";
import { OFFICIAL_ANTHROPIC_PROVIDERS, isClaudeOAuthCredential, stripClaudeCodeIdentityFromBody } from "../concerns/claudeCodeIdentity.js";

const CACHE_CONTROL_5M = { type: "ephemeral" };
const CACHE_CONTROL_1H = { type: "ephemeral", ttl: "1h" };

// Anthropic rejects a tool carrying BOTH defer_loading:true and cache_control
// ("Tools defer_loading cannot use prompt caching", #3567). MCP clients put
// deferred tools at the tail, which is exactly where the cache anchor lands.
// Anchor on the last tool that CAN be cached instead of dropping caching.
export function lastCacheableToolIndex(tools) {
  if (!Array.isArray(tools)) return -1;
  for (let i = tools.length - 1; i >= 0; i--) {
    if (tools[i]?.defer_loading !== true) return i;
  }
  return -1;
}

// Check if message has valid non-empty content
export function hasValidContent(msg) {
  if (typeof msg.content === "string" && msg.content.trim()) return true;
  if (Array.isArray(msg.content)) {
    return msg.content.some(block =>
      (block.type === CLAUDE_BLOCK.TEXT && block.text?.trim()) ||
      block.type === CLAUDE_BLOCK.TOOL_USE ||
      block.type === CLAUDE_BLOCK.TOOL_RESULT ||
      block.type === CLAUDE_BLOCK.IMAGE ||
      block.type === CLAUDE_BLOCK.DOCUMENT
    );
  }
  return false;
}

// Fix tool_use/tool_result ordering for Claude API
// 1. Assistant message with tool_use: remove text AFTER tool_use (Claude doesn't allow)
// 2. Merge consecutive same-role messages
export function fixToolUseOrdering(messages) {
  if (messages.length <= 1) return messages;

  // Pass 1: Fix assistant messages with tool_use - remove text after tool_use
  for (const msg of messages) {
    if (msg.role === ROLE.ASSISTANT && Array.isArray(msg.content)) {
      const hasToolUse = msg.content.some(b => b.type === CLAUDE_BLOCK.TOOL_USE);
      if (hasToolUse) {
        // Keep only: thinking blocks + tool_use blocks (remove text blocks after tool_use)
        const newContent = [];
        let foundToolUse = false;

        for (const block of msg.content) {
          if (block.type === CLAUDE_BLOCK.TOOL_USE) {
            foundToolUse = true;
            newContent.push(block);
          } else if (block.type === CLAUDE_BLOCK.THINKING || block.type === CLAUDE_BLOCK.REDACTED_THINKING) {
            newContent.push(block);
          } else if (!foundToolUse) {
            // Keep text blocks BEFORE tool_use
            newContent.push(block);
          }
          // Skip text blocks AFTER tool_use
        }

        msg.content = newContent;
      }
    }
  }

  // Pass 2: Merge consecutive same-role messages
  const merged = [];

  for (const msg of messages) {
    const last = merged[merged.length - 1];

    if (last && last.role === msg.role) {
      // Merge content arrays
      const lastContent = Array.isArray(last.content) ? last.content : [{ type: CLAUDE_BLOCK.TEXT, text: last.content }];
      const msgContent = Array.isArray(msg.content) ? msg.content : [{ type: CLAUDE_BLOCK.TEXT, text: msg.content }];

      // Put tool_result first, then other content
      const toolResults = [...lastContent.filter(b => b.type === CLAUDE_BLOCK.TOOL_RESULT), ...msgContent.filter(b => b.type === CLAUDE_BLOCK.TOOL_RESULT)];
      const otherContent = [...lastContent.filter(b => b.type !== CLAUDE_BLOCK.TOOL_RESULT), ...msgContent.filter(b => b.type !== CLAUDE_BLOCK.TOOL_RESULT)];

      last.content = [...toolResults, ...otherContent];
    } else {
      // Ensure content is array
      const content = Array.isArray(msg.content) ? msg.content : [{ type: CLAUDE_BLOCK.TEXT, text: msg.content }];
      merged.push({ role: msg.role, content: [...content] });
    }
  }

  return merged;
}

// Thinking wire shape is model-generation specific. Capabilities own the
// forward direction (enabled → adaptive for Claude 5+), while the legacy
// downgrade stays scoped to Haiku ≤4.5 exactly as before: widening it to every
// claude-budget model would silently rewrite Opus 4.5 / Sonnet 4.5 and any
// future model that still resolves through the generic *claude* fallback.
function thinkingFormatFor(model) {
  return getCapabilitiesForModel(null, model).thinkingFormat;
}

// Parse the Claude family generation from common id spellings:
//   claude-haiku-5-5, claude-haiku-5.5, claude-haiku-4-5-20251001,
//   claude-3-5-haiku-20241022, claude-4-5-haiku, provider-prefixed ids.
// Date suffixes must never be read as a version (20241022 is not "generation
// 20241022"), which is why one/two digits are required on each side.
const CLAUDE_FAMILIES = "opus|sonnet|haiku|fable|mythos";
function claudeGeneration(model) {
  const id = String(model ?? "").toLowerCase().replace(/\./g, "-");
  const familyFirst = id.match(new RegExp(`(?:${CLAUDE_FAMILIES})-(\\d{1,2})(?:-(\\d{1,2}))?(?:-|$)`));
  if (familyFirst) {
    return { major: Number(familyFirst[1]), minor: familyFirst[2] ? Number(familyFirst[2]) : 0 };
  }
  const versionFirst = id.match(new RegExp(`claude-(\\d{1,2})(?:-(\\d{1,2}))?-(?:${CLAUDE_FAMILIES})(?:-|$)`));
  if (versionFirst) {
    return { major: Number(versionFirst[1]), minor: versionFirst[2] ? Number(versionFirst[2]) : 0 };
  }
  return null;
}

// Per Anthropic docs (extended-thinking): 4.5 and older are enabled-only,
// 4.6 still accepts enabled (deprecated), 4.7+ reject it and require adaptive.
function isAdaptiveOnlyClaude(model) {
  const gen = claudeGeneration(model);
  if (!gen) return false;
  return gen.major >= 5 || (gen.major === 4 && gen.minor >= 7);
}

// Haiku 4.5 and older reject adaptive + effort; Haiku 5+ moved to adaptive
// (Anthropic 400, 2026-10-20: "thinking.type.enabled is not supported for
// this model"). Unknown/alias names without a generation keep the historical
// downgrade so older proxy spellings do not regress.
function isLegacyHaiku(model) {
  if (!/haiku/i.test(String(model))) return false;
  const gen = claudeGeneration(model);
  return gen ? gen.major < 5 : true;
}

// Fix only an incompatible thinking shape, leaving every other field alone.
// Used by both the transformed and the native-faithful passthrough paths: a
// shape the target model rejects is not fidelity, it is a guaranteed 400.
export function normalizeClaudeThinkingShape(body, model = "") {
  if (!body || typeof body !== "object") return body;

  const format = thinkingFormatFor(model);
  if (format === "claude-adaptive" && isAdaptiveOnlyClaude(model) && body.thinking?.type === "enabled") {
    // 4.7+ / 5.x reject enabled; adaptive is the only switch they accept.
    // Claude 4.6 still accepts enabled, so leave it untouched there.
    // Drop the budget (invalid in this shape) and let the model pick its default.
    body.thinking = { type: "adaptive" };
    return body;
  }

  if (isLegacyHaiku(model)) {
    if (body.thinking?.type === "adaptive") {
      body.thinking = { type: "enabled", budget_tokens: 10000 };
    }
    if (body.output_config?.effort != null) {
      delete body.output_config.effort;
      if (Object.keys(body.output_config).length === 0) delete body.output_config;
    }
  }

  return body;
}

function handlesThinkingBlocks(provider) {
  return provider === "claude" || provider?.startsWith("anthropic-compatible") || provider === "deepseek";
}

function buildThinkingPlaceholder(provider) {
  const block = {
    type: CLAUDE_BLOCK.THINKING,
    thinking: ".",
  };

  // DeepSeek's Anthropic-compatible endpoint requires a thinking block in
  // thinking mode, but it does not need Anthropic's signed-thinking fallback.
  // Native Anthropic (claude) validates HMAC signatures and rejects synthetic signatures.
  if (provider !== "deepseek" && provider !== "claude") {
    block.signature = DEFAULT_THINKING_CLAUDE_SIGNATURE;
  }

  return block;
}

// Anthropic validates server_tool_use ids against this pattern and rejects the
// whole request with a 400 when one does not match. A combo that falls back to a
// provider with its own built-in tools (z.ai/glm emits OpenAI-style `call_` ids for
// its analyze_image tool) leaves such blocks in the history, so every later Claude
// turn carries a poisoned id.
const CLAUDE_SERVER_TOOL_USE_ID = /^srvtoolu_[a-zA-Z0-9_]+$/;

function hasForeignServerToolUseId(block) {
  return block?.type === CLAUDE_BLOCK.SERVER_TOOL_USE
    && !CLAUDE_SERVER_TOOL_USE_ID.test(String(block.id ?? ""));
}

// Signature literals the router itself invents when carrying reasoning across a
// non-Anthropic provider. Anthropic rejects any of them with
// `400 ... Invalid 'signature' in 'thinking' block`, so they are dropped before
// dispatch. `"reasoning"` was stamped by openai-to-claude and reached upstream
// live on 2026-11-30 (ollama history → anthropic/claude-opus-5-5).
//
// Deliberately a known-bad list, not a validity check: an opaque signature this
// router cannot parse may still be genuine for the target (the existing
// passthrough tests pin that), and dropping it would also risk Anthropic's
// "expected thinking block" error on a continued turn.
const SYNTHETIC_CLAUDE_SIGNATURES = new Set([
  DEFAULT_THINKING_CLAUDE_SIGNATURE,
  DEFAULT_THINKING_GEMINI_SIGNATURE,
  "reasoning",
]);

// Strip synthetic signatures injected by the router during prior combo turns (e.g. with DeepSeek/OpenAI)
// and foreign server tool uses that Anthropic rejects with 400.
export function stripSyntheticClaudeSignatures(body) {
  if (!body || !Array.isArray(body.messages)) return body;

  const droppedServerToolUseIds = new Set();
  for (const msg of body.messages) {
    if (msg.role !== ROLE.ASSISTANT || !Array.isArray(msg.content)) continue;
    const kept = [];
    for (const block of msg.content) {
      if (block?.type === CLAUDE_BLOCK.THINKING) {
        // A thinking block Anthropic cannot verify is rejected either way:
        // a known-bad literal gives "Invalid `signature`", a missing one is
        // equally unusable. Both are dropped.
        if (!block.signature || SYNTHETIC_CLAUDE_SIGNATURES.has(block.signature)) {
          continue;
        }
      } else if (block?.type === CLAUDE_BLOCK.REDACTED_THINKING) {
        // Redacted blocks carry `data`; a missing signature is normal there.
        if (SYNTHETIC_CLAUDE_SIGNATURES.has(block.signature)) {
          continue;
        }
      }
      if (block?.type === "advisor_tool_result" || (block?.type === CLAUDE_BLOCK.SERVER_TOOL_USE && block?.name === "advisor")) {
        continue;
      }
      if (hasForeignServerToolUseId(block)) {
        if (block.id != null) droppedServerToolUseIds.add(String(block.id));
        continue;
      }
      kept.push(block);
    }
    msg.content = kept;
  }

  if (droppedServerToolUseIds.size > 0) {
    for (const msg of body.messages) {
      if (!Array.isArray(msg.content)) continue;
      msg.content = msg.content.filter(block => !(
        (block?.type === CLAUDE_BLOCK.TOOL_RESULT || block?.type === CLAUDE_BLOCK.WEB_SEARCH_TOOL_RESULT)
        && droppedServerToolUseIds.has(String(block.tool_use_id ?? ""))
      ));
    }
  }

  body.messages = body.messages.filter(msg => {
    if (typeof msg.content === "string") return msg.content.trim().length > 0;
    if (!Array.isArray(msg.content)) return true;
    return msg.content.length > 0;
  });

  return body;
}

/**
 * Sanitize tools for Anthropic Messages API and upstream compatibility.
 * - Strips Claude Code experimental advisor_tool (type: "advisor_tool") which is a server-side
 *   tool that Anthropic API rejects with 400 when missing enterprise server-side enablement
 *   or when specifying non-Anthropic alias models (e.g. tools.N.model: 9-fable).
 * - Deletes body.tools and body.tool_choice if the tools array becomes empty after stripping.
 */
export function sanitizeClaudeTools(body) {
  if (!body || !Array.isArray(body.tools)) return body;

  body.tools = body.tools.filter(tool => {
    if (!tool || typeof tool !== "object") return false;
    if (tool.type === "advisor_tool") return false;
    return true;
  });

  if (body.tools.length === 0) {
    delete body.tools;
    delete body.tool_choice;
  }

  return body;
}

// Normalize a native Claude passthrough body to match Anthropic Messages API spec.
// Newer Cowork/Claude Code clients emit beta-only shapes that OAuth endpoints reject:
// 1. thinking shape the model generation rejects (adaptive vs enabled+budget)
// 2. output_config.effort on models that don't support it
// 3. role "system" messages (mid-conversation-system beta) → only top-level system is allowed
// 4. server_tool_use blocks carrying a foreign (non-srvtoolu_) id → rejected outright
// 5. advisor_tool blocks that Anthropic rejects with 400
export function normalizeClaudePassthrough(body, model = "") {
  if (!body || typeof body !== "object") return body;

  delete body.reasoning_effort;
  delete body.reasoning;

  // 1 + 2. Coerce the thinking shape/effort for this model generation
  normalizeClaudeThinkingShape(body, model);

  // Sanitize tools (drop unsupported advisor_tool)
  sanitizeClaudeTools(body);

  // Claude API allows at most one role:"system" (which is top-level).
  // Some clients (e.g. Cowork) emit role:"system" messages in messages array.
  // Fold them into the user prompt or top-level system.
  if (Array.isArray(body.messages)) {
    const messages = [];
    for (const msg of body.messages) {
      if (msg.role !== ROLE.SYSTEM) {
        messages.push(msg);
        continue;
      }
      const text = typeof msg.content === "string"
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content.map(b => (typeof b === "string" ? b : b?.text || "")).join("\n")
          : "";
      if (!text.trim()) continue;

      // Copy-on-write: the caller's body is reused across account-fallback
      // attempts, so folding must never mutate the original message.
      const block = { type: CLAUDE_BLOCK.TEXT, text };
      const prev = messages[messages.length - 1];
      if (prev?.role === ROLE.USER) {
        const content = typeof prev.content === "string"
          ? [{ type: CLAUDE_BLOCK.TEXT, text: prev.content }]
          : Array.isArray(prev.content) ? [...prev.content] : [];
        messages[messages.length - 1] = { ...prev, content: [...content, block] };
        continue;
      }
      messages.push({ role: ROLE.USER, content: [block] });
    }
    body.messages = messages;
  }

  // 3. Drop thinking blocks whose signature is not Claude's (combo mixes models,
  // so foreign signatures leak into history and Anthropic rejects them).
  const thinkingEnabled = body.thinking?.type === "enabled";
  const droppedServerToolUseIds = new Set();
  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (msg.role !== ROLE.ASSISTANT || !Array.isArray(msg.content)) continue;
      let hasToolUse = false;
      let hasKeptThinking = false;
      const kept = [];
      for (const block of msg.content) {
        if (block.type === CLAUDE_BLOCK.THINKING || block.type === CLAUDE_BLOCK.REDACTED_THINKING) {
          if (isValidClaudeSignature(block.signature)) {
            hasKeptThinking = true;
            kept.push(block);
          }
          continue;
        }
        if (block?.type === "advisor_tool_result" || (block?.type === CLAUDE_BLOCK.SERVER_TOOL_USE && block?.name === "advisor")) {
          continue;
        }
        if (hasForeignServerToolUseId(block)) {
          if (block.id != null) droppedServerToolUseIds.add(String(block.id));
          continue;
        }
        if (block.type === CLAUDE_BLOCK.TOOL_USE) hasToolUse = true;
        kept.push(block);
      }
      msg.content = kept;
      // Do not inject synthetic thinking placeholders here — Anthropic strictly validates
      // thinking signatures via HMAC, and synthetic signatures cause 400 "Invalid signature in thinking block".
    }
  }

  // A dropped server_tool_use leaves its result behind; Anthropic rejects a
  // tool_result that references an id no block declares, so both halves must go.
  if (droppedServerToolUseIds.size > 0 && Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (!Array.isArray(msg.content)) continue;
      const kept = msg.content.filter(block => !(
        (block?.type === CLAUDE_BLOCK.TOOL_RESULT || block?.type === CLAUDE_BLOCK.WEB_SEARCH_TOOL_RESULT)
        && droppedServerToolUseIds.has(String(block.tool_use_id ?? ""))
      ));
      if (kept.length !== msg.content.length) {
        msg.content = kept;
      }
    }
  }

  // 5. Drop empty text blocks and any message left with no content at all.
  // Anthropic rejects `messages.N.content` blocks with empty text (400
  // "text content blocks must be non-empty"); a message whose blocks were all
  // stripped above must be dropped, not padded with an empty placeholder.
  if (Array.isArray(body.messages)) {
    body.messages = body.messages.filter(msg => {
      if (typeof msg.content === "string") return msg.content.trim().length > 0;
      if (!Array.isArray(msg.content)) return true;
      msg.content = msg.content.filter(block =>
        !(block?.type === CLAUDE_BLOCK.TEXT && !String(block.text ?? "").trim()));
      return msg.content.length > 0;
    });
  }

  return body;
}

// Put a 5m breakpoint on the last cache-eligible block of a message.
// thinking/redacted_thinking blocks do not accept cache_control.
function markLastCacheableBlock(msg) {
  if (!Array.isArray(msg?.content)) return false;
  for (let i = msg.content.length - 1; i >= 0; i--) {
    const block = msg.content[i];
    if (typeof block !== "object" || block === null) continue;
    if (block.type === CLAUDE_BLOCK.THINKING || block.type === CLAUDE_BLOCK.REDACTED_THINKING) continue;
    block.cache_control = { ...CACHE_CONTROL_5M };
    return true;
  }
  return false;
}

// Re-anchor cache breakpoints on a Claude passthrough body (same policy as
// prepareClaudeRequest): last tool + last system block at 1h, last assistant at 5m.
// The client's own markers point at pre-normalization offsets, so they are dropped.
// Must run LAST, after every step that can reshape system/tools/messages
// (normalize, tool dedupe, token savers) — otherwise the anchor drifts off the tail.
export function anchorClaudeCache(body) {
  if (!body || typeof body !== "object") return body;

  if (Array.isArray(body.system)) {
    const last = body.system.length - 1;
    body.system.forEach((block, i) => {
      if (typeof block !== "object" || block === null) return;
      if (i === last) block.cache_control = { ...CACHE_CONTROL_1H };
      else delete block.cache_control;
    });
  }

  if (Array.isArray(body.tools)) {
    const last = lastCacheableToolIndex(body.tools);
    body.tools.forEach((tool, i) => {
      if (i === last) tool.cache_control = { ...CACHE_CONTROL_1H };
      else delete tool.cache_control;
    });
  }

  if (Array.isArray(body.messages)) {
    let anchored = null;
    for (let i = body.messages.length - 1; i >= 0; i--) {
      const msg = body.messages[i];
      if (!Array.isArray(msg.content)) continue;
      for (const block of msg.content) delete block.cache_control;

      // Prefer the last assistant turn: it ends a completed exchange, so the
      // prefix up to it stays byte-stable across the following requests.
      if (anchored || msg.role !== ROLE.ASSISTANT) continue;
      anchored = markLastCacheableBlock(msg);
    }

    // First turn of a conversation has no assistant yet — anchor the final
    // message instead, so the opening prompt is cached rather than paid twice.
    if (!anchored) {
      for (let i = body.messages.length - 1; i >= 0 && !anchored; i--) {
        anchored = markLastCacheableBlock(body.messages[i]);
      }
    }
  }

  return body;
}

// Prepare request for Claude format endpoints
// - Cleanup cache_control
// - Filter empty messages
// - Add thinking block for Anthropic endpoint (provider === "claude")
// - Fix tool_use/tool_result ordering
// - Apply cloaking (billing header + fake user ID) for OAuth tokens
export function prepareClaudeRequest(body, provider = null, apiKey = null, connectionId = null, rawHeaders = null, sessionId = null) {
  // quirk: MiniMax's Claude-compatible endpoint rejects Anthropic's output_config (400 invalid params)
  if (PROVIDERS[provider]?.quirks?.dropOutputConfig) {
    delete body.output_config;
  }

  // Clamp max_tokens to the model's real output ceiling. Models whose caps
  // declare a higher maxOutput (e.g. Opus 4.8 / Sonnet 4.6 = 128000) are allowed
  // up to it, so max-effort thinking gets full budget; others fall back to the
  // conservative 64000 default.
  if (body.max_tokens) {
    const ceiling = getCapabilitiesForModel(provider, body.model).maxOutput || DEFAULT_MAX_TOKENS;
    if (body.max_tokens > ceiling) body.max_tokens = ceiling;

    // Reconcile against thinking budget. applyThinking (thinkingUnified.js) runs
    // AFTER adjustMaxTokens capped max_tokens, and the claude-budget format maps
    // max effort → budget_tokens 128000 — larger than the clamped max_tokens.
    // Anthropic requires max_tokens strictly greater than budget_tokens (else 400).
    // Prefer raising max_tokens to preserve the requested thinking depth; if the
    // budget alone meets/exceeds the ceiling, cap output and shrink the budget so
    // some tokens remain for the answer.
    if (body.thinking?.type === "enabled" && body.thinking.budget_tokens && body.thinking.budget_tokens >= body.max_tokens) {
      body.max_tokens = Math.min(body.thinking.budget_tokens + 1024, ceiling);
      if (body.thinking.budget_tokens >= body.max_tokens) {
        body.thinking.budget_tokens = Math.max(1024, body.max_tokens - 1024);
      }
    }
  }

  // 1. System: normalize string/array/object system blocks into valid { type: "text", text: "..." } blocks
  if (body.system) {
    if (typeof body.system === "string") {
      if (body.system.trim()) {
        body.system = [{ type: CLAUDE_BLOCK.TEXT, text: body.system, cache_control: { type: "ephemeral", ttl: "1h" } }];
      } else {
        delete body.system;
      }
    } else if (Array.isArray(body.system)) {
      body.system = body.system.map((block, i) => {
        const textVal = typeof block === "string"
          ? block
          : (typeof block?.text === "string"
            ? block.text
            : (typeof block?.content === "string"
              ? block.content
              : (block?.text !== undefined
                ? String(block.text)
                : (block?.content !== undefined
                  ? String(block.content)
                  : (typeof block === "object" && block !== null ? JSON.stringify(block) : String(block || ""))))));
        const cacheCtrl = i === body.system.length - 1 ? { type: "ephemeral", ttl: "1h" } : undefined;
        return {
          type: CLAUDE_BLOCK.TEXT,
          text: textVal,
          ...(cacheCtrl ? { cache_control: cacheCtrl } : {}),
        };
      }).filter(block => block.text.trim().length > 0);
      if (body.system.length === 0) delete body.system;
    } else if (typeof body.system === "object" && body.system !== null) {
      const textVal = typeof body.system.text === "string"
        ? body.system.text
        : (typeof body.system.content === "string" ? body.system.content : JSON.stringify(body.system));
      if (textVal.trim()) {
        body.system = [{ type: CLAUDE_BLOCK.TEXT, text: textVal, cache_control: { type: "ephemeral", ttl: "1h" } }];
      } else {
        delete body.system;
      }
    }
  }

  // Strip the Claude Code identity line on API-key traffic after normalization,
  // so every shape (client-sent or bridge-injected) is covered.
  neutralizeIdentityForApiKey(body, provider, apiKey);

// Anthropic refuses the Claude Code identity line when the request carries an
// API key: 400 "Your credit balance is too low to access the Anthropic API",
// raised before the model runs. The OAuth path is accepted. See
// concerns/claudeCodeIdentity.js for the live proof and the string list.
function neutralizeIdentityForApiKey(body, provider, apiKey) {
  if (!OFFICIAL_ANTHROPIC_PROVIDERS.has(provider)) return;
  if (isClaudeOAuthCredential(apiKey)) return;
  stripClaudeCodeIdentityFromBody(body);
}

function normalizeClaudeContentBlock(block) {
  if (typeof block === "string") {
    return { type: CLAUDE_BLOCK.TEXT, text: block };
  }
  if (!block || typeof block !== "object") {
    return { type: CLAUDE_BLOCK.TEXT, text: String(block ?? "") };
  }

  const { cache_control, ...rest } = block;
  const VALID_TYPES = new Set([
    CLAUDE_BLOCK.TEXT,
    CLAUDE_BLOCK.IMAGE,
    CLAUDE_BLOCK.TOOL_USE,
    CLAUDE_BLOCK.TOOL_RESULT,
    CLAUDE_BLOCK.THINKING,
    CLAUDE_BLOCK.DOCUMENT || "document",
    "redacted_thinking"
  ]);

  if (rest.type === CLAUDE_BLOCK.TOOL_RESULT || rest.tool_use_id) {
    rest.type = CLAUDE_BLOCK.TOOL_RESULT;
    if (Array.isArray(rest.content)) {
      rest.content = rest.content.map(trItem => normalizeClaudeContentBlock(trItem));
    } else if (rest.content && typeof rest.content === "object") {
      if (rest.content.type && VALID_TYPES.has(rest.content.type)) {
        rest.content = [normalizeClaudeContentBlock(rest.content)];
      } else {
        const textVal = typeof rest.content.text === "string"
          ? rest.content.text
          : (rest.content.content !== undefined ? String(rest.content.content) : JSON.stringify(rest.content));
        rest.content = textVal;
      }
    } else if (rest.content === undefined || rest.content === null) {
      rest.content = "";
    }
    return rest;
  }

  if (rest.type === CLAUDE_BLOCK.TEXT || (!rest.type && (typeof rest.text === "string" || typeof rest.content === "string"))) {
    const textVal = typeof rest.text === "string"
      ? rest.text
      : (typeof rest.content === "string"
        ? rest.content
        : (rest.text !== undefined ? String(rest.text) : (rest.content !== undefined ? String(rest.content) : JSON.stringify(rest))));
    return { type: CLAUDE_BLOCK.TEXT, text: textVal };
  }

  if (VALID_TYPES.has(rest.type)) {
    delete rest.content; // Never leave stray content field on non-tool_result block
    return rest;
  }

  const fallbackText = typeof rest.text === "string" ? rest.text : (typeof rest.content === "string" ? rest.content : JSON.stringify(rest));
  return { type: CLAUDE_BLOCK.TEXT, text: fallbackText };
}

  // 2. Messages: process in optimized passes
  if (body.messages && Array.isArray(body.messages)) {
    const len = body.messages.length;
    let filtered = [];

    // Pass 1: remove cache_control + normalize content blocks (including tool_result contents) + filter empty messages
    for (let i = 0; i < len; i++) {
      const msg = body.messages[i];

      // Normalize content blocks & remove cache_control
      if (Array.isArray(msg.content)) {
        msg.content = msg.content
          .map(block => normalizeClaudeContentBlock(block))
          .filter(block => block.type !== CLAUDE_BLOCK.TEXT || block.text.trim().length > 0);
      } else if (typeof msg.content === "object" && msg.content !== null) {
        msg.content = [normalizeClaudeContentBlock(msg.content)];
      } else if (typeof msg.content === "string") {
        msg.content = [{ type: CLAUDE_BLOCK.TEXT, text: msg.content }];
      } else if (msg.content === undefined || msg.content === null) {
        msg.content = [{ type: CLAUDE_BLOCK.TEXT, text: "" }];
      }

      // Keep final assistant even if empty, otherwise check valid content
      const isFinalAssistant = i === len - 1 && msg.role === "assistant";
      if (isFinalAssistant || hasValidContent(msg)) {
        if (Array.isArray(msg.content) && msg.content.length === 0) {
          msg.content = [{ type: CLAUDE_BLOCK.TEXT, text: " " }];
        }
        filtered.push(msg);
      }
    }

    // Pass 1.5: Fix tool_use/tool_result ordering
    // Each tool_use must have tool_result in the NEXT message (not same message with other content)
    filtered = fixToolUseOrdering(filtered);

    body.messages = filtered;

    // Check if thinking is enabled AND last message is from user
    const lastMessage = filtered[filtered.length - 1];
    const lastMessageIsUser = lastMessage?.role === "user";
    const thinkingEnabled = body.thinking?.type === "enabled" && lastMessageIsUser;

    // Pass 2 (reverse): add cache_control to last assistant + handle thinking for Anthropic
    let lastAssistantProcessed = false;
    for (let i = filtered.length - 1; i >= 0; i--) {
      const msg = filtered[i];

      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        // Add cache_control to last non-thinking block of first (from end) assistant with content
        // thinking/redacted_thinking blocks do not support cache_control
        if (!lastAssistantProcessed && msg.content.length > 0) {
          for (let j = msg.content.length - 1; j >= 0; j--) {
            const block = msg.content[j];
            if (block.type !== CLAUDE_BLOCK.THINKING && block.type !== CLAUDE_BLOCK.REDACTED_THINKING) {
              block.cache_control = { type: "ephemeral" };
              break;
            }
          }
          lastAssistantProcessed = true;
        }

        // Handle thinking blocks for Anthropic-compatible endpoints.
        if (handlesThinkingBlocks(provider)) {
          let hasToolUse = false;
          let hasKeptThinking = false;

          // Claude native: preserve valid signatures, drop invalid blocks.
          // anthropic-compatible: replace with default (safe fallback for lenient upstreams).
          // DeepSeek: keep existing thinking as-is; add an unsigned placeholder only if missing.
          const isClaudeNative = provider === "claude";
          const isDeepSeek = provider === "deepseek";
          const kept = [];
          for (const block of msg.content) {
            const isThinking = block.type === CLAUDE_BLOCK.THINKING || block.type === CLAUDE_BLOCK.REDACTED_THINKING;
            if (isThinking) {
              if (isClaudeNative) {
                if (isValidClaudeSignature(block.signature)) {
                  hasKeptThinking = true;
                  kept.push(block);
                }
              } else if (isDeepSeek) {
                hasKeptThinking = true;
                kept.push(block);
              } else {
                block.signature = DEFAULT_THINKING_CLAUDE_SIGNATURE;
                hasKeptThinking = true;
                kept.push(block);
              }
              continue;
            }
            if (block.type === CLAUDE_BLOCK.TOOL_USE) hasToolUse = true;
            kept.push(block);
          }
          msg.content = kept;

          // Add thinking block if thinking enabled + has tool_use but no thinking (non-native providers only)
          if (thinkingEnabled && !hasKeptThinking && hasToolUse && !isClaudeNative) {
            msg.content.unshift(buildThinkingPlaceholder(provider));
          }
        }
      }
    }
  }

  // 3. Tools: normalize tools & tool_choice to Anthropic-native shape for all providers
  if (body.tools && Array.isArray(body.tools)) {
    const validTools = body.tools.filter(
      (tool) => tool && typeof tool === "object" && (!tool.type || tool.type === "function" || tool.name || tool.function?.name)
    );
    const lastCacheable = lastCacheableToolIndex(validTools);
    body.tools = validTools.map((tool, i) => {
      let name = tool.name;
      let description = tool.description;
      let input_schema = tool.input_schema || tool.parameters;

      if (tool.function) {
        name = name || tool.function.name;
        description = description || tool.function.description;
        input_schema = input_schema || tool.function.parameters || tool.function.input_schema;
      }

      const { cache_control: _droppedCc, function: _fn, ...extraProps } = tool;
      if (extraProps.type === "function") delete extraProps.type;

      const normalizedTool = {
        ...extraProps,
        name: String(name || "unknown_tool"),
        ...(description ? { description: String(description) } : {}),
        input_schema: (input_schema && typeof input_schema === "object") ? input_schema : { type: "object", properties: {} }
      };

      if (i === lastCacheable) {
        normalizedTool.cache_control = { type: "ephemeral", ttl: "1h" };
      }
      return normalizedTool;
    });

    // Remove tools array and tool_choice if empty after filtering
    if (body.tools.length === 0) {
      delete body.tools;
      delete body.tool_choice;
    }
  }

  // Normalize tool_choice to Anthropic format
  if (body.tool_choice) {
    if (typeof body.tool_choice === "string") {
      if (body.tool_choice === "auto") body.tool_choice = { type: "auto" };
      else if (body.tool_choice === "required" || body.tool_choice === "any") body.tool_choice = { type: "any" };
      else if (body.tool_choice === "none") body.tool_choice = { type: "none" };
      else delete body.tool_choice;
    } else if (typeof body.tool_choice === "object" && body.tool_choice !== null) {
      if (body.tool_choice.type === "function" && body.tool_choice.function?.name) {
        body.tool_choice = { type: "tool", name: body.tool_choice.function.name };
      } else if (body.tool_choice.type === "tool" && body.tool_choice.name) {
        // Already valid Anthropic tool_choice
      } else if (body.tool_choice.type === "auto" || body.tool_choice.type === "any" || body.tool_choice.type === "none") {
        // Already valid Anthropic tool_choice
      } else {
        delete body.tool_choice;
      }
    } else {
      delete body.tool_choice;
    }
  }

  // Apply cloaking for OAuth tokens (billing header + fake user ID)
  // session_id in user_id must match X-Claude-Code-Session-Id for fingerprint consistency
  const providerStr = typeof provider === "string" ? provider : (provider?.provider || "");
  if ((providerStr === "claude" || providerStr.startsWith("anthropic-compatible")) && apiKey) {
    const sid = sessionId || resolveSessionId({ headers: rawHeaders, body, connectionId, scope: "claude" });
    body = applyCloaking(body, apiKey, sid);
  }

  return body;
}
