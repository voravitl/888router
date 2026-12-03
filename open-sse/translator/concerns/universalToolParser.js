// Universal Tool Call Response Parser (Layer 3)
// Extracts XML <tool_call> tags, Markdown JSON blocks, or ReAct patterns from raw assistant output
// and converts them to standard tool_calls format with Strict Schema Name Matching.

import { repairAndParseJson } from "./jsonAutoRepair.js";
import { randomUUID } from "node:crypto";

// Response-side ids must be unique: a stream can parse several blocks and a session many turns,
// and a repeated id ("call_msg0_tc0_shell") makes clients reject it as "Duplicate tool input start".
function newToolCallId(name) {
  return `call_${randomUUID().replace(/-/g, "").slice(0, 16)}_${String(name).replace(/[^a-zA-Z0-9_-]/g, "")}`;
}

const XML_TOOL_CALL_REGEX = /<(?:tool_call|tool_use|function_call)>([\s\S]*?)(?:<\/(?:tool_call|tool_use|function_call|call_call|\uFF5C{1,2}DSML\uFF5C{1,2}[\s\w_]*|\uFF5C{1,2})>|(?=<(?:tool_call|tool_use|function_call)>))/gi;
const MARKDOWN_JSON_REGEX = /```json\s*(\{[\s\S]*?"name"[\s\S]*?\})\s*```/gi;

// DeepSeek emits tags built from the fullwidth vertical bar (U+FF5C), not "|" —
// in both double (<｜｜DSML｜｜invoke>) and single (<｜DSML｜ invoke>) forms with optional whitespace.
const DSML_NS_SRC = "\\uFF5C{1,2}DSML\\uFF5C{1,2}\\s*";
const DSML_INVOKE_REGEX = new RegExp(
  `<${DSML_NS_SRC}invoke\\s+name="([^"]+)"[^>]*>([\\s\\S]*?)</${DSML_NS_SRC}invoke>`, "gi");
const DSML_PARAM_REGEX = new RegExp(
  `<${DSML_NS_SRC}parameter\\s+name="([^"]+)"(?:\\s+string="(true|false)")?[^>]*>([\\s\\S]*?)</${DSML_NS_SRC}parameter>`, "gi");
const DSML_MARKUP_REGEX = /<\/?\uFF5C{1,2}DSML\uFF5C{1,2}[^>]*>|<\/(?:tool_call|tool_use|function_call|call_call)>|<\uFF5C{1,2}(?:DSML\uFF5C{1,2})?>/gi;

/** Strips lingering DSML / closing tool-call tag residue without altering surrounding whitespace. */
export function stripLingeringToolMarkup(text) {
  return typeof text === "string" ? text.replace(DSML_MARKUP_REGEX, "") : text;
}

/** DSML <parameter> body: string="true" stays verbatim, otherwise parse as JSON. */
function decodeDsmlParam(raw, isString) {
  const value = raw.trim();
  if (isString === "true") return value;
  try { return JSON.parse(value); } catch { return value; }
}

/** Parses native DeepSeek DSML invoke blocks into OpenAI tool_calls. */
function parseDsmlInvokes(text, declaredToolNames) {
  const calls = [];
  DSML_INVOKE_REGEX.lastIndex = 0;
  let m;
  while ((m = DSML_INVOKE_REGEX.exec(text)) !== null) {
    const name = m[1];
    if (declaredToolNames.size > 0 && !declaredToolNames.has(name)) continue;
    const args = {};
    DSML_PARAM_REGEX.lastIndex = 0;
    let p;
    while ((p = DSML_PARAM_REGEX.exec(m[2])) !== null) {
      args[p[1]] = decodeDsmlParam(p[3], p[2]);
    }
    calls.push({
      id: newToolCallId(name),
      type: "function",
      function: { name, arguments: JSON.stringify(args) }
    });
  }
  return calls;
}

/**
 * Rescues JSON the model ended with a stray closing tag instead of closing it, e.g.
 * `{"name":"shell","arguments":{"command":"ls</rfl:parameter>` (seen live from deepseek-v4.1-flash).
 * The tag marks where the model meant the value to end, so we close the open string/braces there.
 * Without such a tag the JSON is merely truncated and stays rejected: completing a cut-off
 * command could run something the model never wrote.
 */
function closeTagTerminatedJson(raw) {
  // Only a parameter-style closer on its own line (`\n</rfl:parameter>`): an inline `</b>` or `</T>`
  // can be real command text, and stripping it would drop the end of what the model wrote.
  const m = raw.trimEnd().match(/^([\s\S]*?)\n[ \t]*<\/((?:[\w.-]+:[\w.-]+|[\w.-]*parameter))>$/i);
  // A matching opener in the body means the closer is real content (e.g. XML written by a heredoc).
  if (!m || m[1].includes(`<${m[2]}`)) return null;
  let out = "";
  let inStr = false;
  let esc = false;
  const closers = [];
  for (const ch of m[1].trim()) {
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      else if (ch === "\n") { out += "\\n"; continue; }
    } else if (ch === '"') inStr = true;
    else if (ch === "{") closers.push("}");
    else if (ch === "[") closers.push("]");
    else if (ch === "}" || ch === "]") closers.pop();
    out += ch;
  }
  if (inStr) out += '"';
  return repairAndParseJson(out + closers.reverse().join(""));
}

/**
 * Extracts declared tool names from body.tools array for Strict Schema Name Matching
 */
export function getDeclaredToolNames(tools) {
  const names = new Set();
  if (!tools || !Array.isArray(tools)) return names;

  for (const t of tools) {
    if (t.function?.name) names.add(t.function.name);
    else if (t.name) names.add(t.name);
  }
  return names;
}

/**
 * Parses raw text response and extracts valid tool_calls.
 * Emits standard OpenAI `tool_calls` array if matches are found.
 */
export function parseUniversalToolCalls(text, declaredToolNames = new Set()) {
  if (!text || typeof text !== "string") {
    return { hasToolCalls: false, text, toolCalls: [] };
  }

  XML_TOOL_CALL_REGEX.lastIndex = 0;
  MARKDOWN_JSON_REGEX.lastIndex = 0;

  const toolCalls = [];
  let cleanText = text;

  // 1. Try matching XML <tool_call>, <tool_use>, <function_call> tags (supporting DSML closing tags)
  let xmlMatch;
  while ((xmlMatch = XML_TOOL_CALL_REGEX.exec(text)) !== null) {
    const rawJsonContent = xmlMatch[1];
    if (!rawJsonContent || !rawJsonContent.trim()) continue;

    const parsed = repairAndParseJson(rawJsonContent) ?? closeTagTerminatedJson(rawJsonContent);

    // Always strip matched XML tag from cleanText
    cleanText = cleanText.replace(xmlMatch[0], "").trim();

    if (parsed && parsed.name && (declaredToolNames.size === 0 || declaredToolNames.has(parsed.name))) {
      const toolName = parsed.name;
      const toolArgs = typeof parsed.arguments === "string"
        ? parsed.arguments
        : JSON.stringify(parsed.arguments || {});

      toolCalls.push({
        id: newToolCallId(toolName),
        type: "function",
        function: {
          name: toolName,
          arguments: toolArgs
        }
      });
    }
  }

  // 1b. Native DeepSeek DSML invoke blocks (no <tool_call> wrapper)
  if (toolCalls.length === 0) {
    const dsmlCalls = parseDsmlInvokes(text, declaredToolNames);
    if (dsmlCalls.length > 0) {
      toolCalls.push(...dsmlCalls);
      cleanText = cleanText.replace(DSML_INVOKE_REGEX, "").trim();
    }
  }

  // 2. Try matching Markdown ```json {"name": ...} ``` code blocks if XML matched nothing
  if (toolCalls.length === 0) {
    let mdMatch;
    while ((mdMatch = MARKDOWN_JSON_REGEX.exec(text)) !== null) {
      const rawJsonContent = mdMatch[1];
      const parsed = repairAndParseJson(rawJsonContent);

      if (parsed && parsed.name && (declaredToolNames.size === 0 || declaredToolNames.has(parsed.name))) {
        const toolName = parsed.name;
        const toolArgs = typeof parsed.arguments === "string"
          ? parsed.arguments
          : JSON.stringify(parsed.arguments || {});

        toolCalls.push({
          id: newToolCallId(toolName),
          type: "function",
          function: {
            name: toolName,
            arguments: toolArgs
          }
        });
        cleanText = cleanText.replace(mdMatch[0], "").trim();
      }
    }
  }

  // Strip any lingering DSML / tool tag residue from cleanText
  cleanText = stripLingeringToolMarkup(cleanText).trim();

  if (toolCalls.length > 0) {
    return {
      hasToolCalls: true,
      text: cleanText.length > 0 ? cleanText : null,
      toolCalls
    };
  }

  return { hasToolCalls: false, text: cleanText, toolCalls: [] };
}
