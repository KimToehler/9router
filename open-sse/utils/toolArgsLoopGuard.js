// Detects a model stuck emitting one tool call's arguments in a loop.
// Reads raw upstream SSE bytes, collects streamed tool-call argument fragments per call
// (Responses API, OpenAI chat and Claude shapes) and reports a violation once the latest
// window of a call's arguments already occurred verbatim `priorRepeats` times earlier.
// Format-agnostic by shape: streams without these shapes (binary executors) never match.

import { TOOL_ARGS_LOOP_GUARD } from "../config/runtimeConfig.js";

const RESPONSES_ARG_EVENTS = new Set(["response.function_call_arguments.delta", "response.custom_tool_call_input.delta"]);

// SSE lines carrying argument deltas are small; a longer run without a newline is a
// non-SSE (binary) upstream, dropped so the buffer stays bounded.
const MAX_LINE_CHARS = 1024 * 1024;

// Cheap pre-filter so ordinary text deltas skip JSON.parse.
const mayCarryToolArgs = (line) =>
  line.includes("arguments") || line.includes("input_json_delta") || line.includes("custom_tool_call_input");

function collectFragments(obj, out) {
  if (RESPONSES_ARG_EVENTS.has(obj?.type)) {
    if (typeof obj.delta === "string") out.push([`r:${obj.item_id ?? obj.output_index}`, obj.delta]);
    return;
  }
  if (obj?.type === "content_block_delta" && obj.delta?.type === "input_json_delta") {
    if (typeof obj.delta.partial_json === "string") out.push([`c:${obj.index}`, obj.delta.partial_json]);
    return;
  }
  if (Array.isArray(obj?.choices)) {
    for (const choice of obj.choices) {
      for (const call of choice?.delta?.tool_calls || []) {
        const args = call?.function?.arguments;
        if (typeof args === "string") out.push([`o:${choice.index ?? 0}:${call.index ?? 0}`, args]);
      }
    }
  }
}

function windowRepeats(text, windowChars, priorRepeats) {
  const window = text.slice(-windowChars);
  const earlier = text.slice(0, -windowChars);
  let count = 0;
  for (let i = earlier.indexOf(window); i !== -1; i = earlier.indexOf(window, i + 1)) {
    if (++count >= priorRepeats) return true;
  }
  return false;
}

/**
 * @param {object} [config] - { enabled, minChars, checkEveryChars, windowChars, priorRepeats }
 * @returns {null | ((chunk: Uint8Array|string) => string|null)} observer returning an abort
 *   reason on the first loop it sees, or null when the guard is disabled
 */
export function createToolArgsLoopGuard(config = TOOL_ARGS_LOOP_GUARD) {
  if (!config.enabled) return null;
  const { minChars, checkEveryChars, windowChars, priorRepeats } = config;
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const calls = new Map();
  let buffer = "";
  let tripped = false;

  const feed = (key, fragment) => {
    let call = calls.get(key);
    if (!call) calls.set(key, call = { text: "", nextCheck: minChars });
    call.text += fragment;
    if (call.text.length < call.nextCheck) return null;
    call.nextCheck = call.text.length + checkEveryChars;
    return windowRepeats(call.text, windowChars, priorRepeats)
      ? `tool call arguments repeat in a loop (${call.text.length} chars)`
      : null;
  };

  return (chunk) => {
    if (tripped) return null;
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    if (buffer.length > MAX_LINE_CHARS) buffer = "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:") || !mayCarryToolArgs(trimmed)) continue;
      let obj;
      try { obj = JSON.parse(trimmed.slice(5).trim()); } catch { continue; }
      const fragments = [];
      collectFragments(obj, fragments);
      for (const [key, fragment] of fragments) {
        const reason = feed(key, fragment);
        if (reason) { tripped = true; return reason; }
      }
    }
    return null;
  };
}
