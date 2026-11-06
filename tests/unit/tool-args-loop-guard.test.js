import { describe, expect, it } from "vitest";

import { createToolArgsLoopGuard } from "../../open-sse/utils/toolArgsLoopGuard.js";
import { pipeWithDisconnect, createStreamController } from "../../open-sse/utils/streamHandler.js";
import { buildStreamErrorBytes } from "../../open-sse/utils/streamHelpers.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const CONFIG = { enabled: true, minChars: 8192, checkEveryChars: 2048, windowChars: 1024, priorRepeats: 2 };
const enc = new TextEncoder();

// One SSE line per argument fragment, in each upstream shape that streams tool arguments.
const SHAPES = {
  responses: (frag) => `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: frag })}\n\n`,
  claude: (frag) => `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: frag } })}\n\n`,
  openai: (frag) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: frag } }] } }] })}\n\n`,
};

// Feed `args` as small fragments, re-sliced into byte chunks that cut lines and
// multi-byte characters apart. Returns the first violation and how many chars were sent.
function run(guard, shape, args) {
  const sse = enc.encode(args.match(/[\s\S]{1,4}/g).map(SHAPES[shape]).join(""));
  let sentChars = 0;
  for (let i = 0; i < sse.length; i += 37) {
    const reason = guard(sse.subarray(i, i + 37));
    if (reason) return { reason, sentChars: Math.round((i / sse.length) * args.length) };
  }
  return { reason: null, sentChars: args.length };
}

// A read call whose path list cycles through the same 12 paths, like the captured runaway.
const loopingPaths = () => {
  const paths = Array.from({ length: 12 }, (_, i) => `/repo/server/src/main/kotlin/eu/app/module${i}/Component${i}Repository.kt`);
  return `{"path":"${Array.from({ length: 400 }, (_, i) => paths[i % paths.length]).join("; ")}"}`;
};

describe("createToolArgsLoopGuard", () => {
  for (const shape of Object.keys(SHAPES)) {
    it(`stops a looping ${shape} tool call soon after the minimum size`, () => {
      const { reason, sentChars } = run(createToolArgsLoopGuard(CONFIG), shape, loopingPaths());
      expect(reason).toMatch(/^tool call arguments repeat in a loop/);
      expect(sentChars).toBeLessThan(CONFIG.minChars + 3 * CONFIG.checkEveryChars);
    });
  }

  it("lets a large write with non-repeating content through", () => {
    const content = Array.from({ length: 3000 }, (_, i) => `line ${i}: value ${(i * 2654435761) % 1000003} — ü`).join("\\n");
    const { reason } = run(createToolArgsLoopGuard(CONFIG), "claude", `{"path":"big.txt","content":"${content}"}`);
    expect(reason).toBeNull();
  });

  it("is disabled by config", () => {
    expect(createToolArgsLoopGuard({ ...CONFIG, enabled: false })).toBeNull();
  });
});

describe("guard abort through pipeWithDisconnect", () => {
  it("ends the stream with the guard's reason", async () => {
    const ctrl = createStreamController({ provider: "codex", model: "test" });
    const sse = enc.encode(loopingPaths().match(/[\s\S]{1,4}/g).map(SHAPES.openai).join(""));
    let offset = 0;
    const upstream = new ReadableStream({
      start(controller) {
        ctrl.signal.addEventListener("abort", () => controller.error(new Error("aborted")), { once: true });
      },
      pull(controller) {
        if (offset >= sse.length) return controller.close();
        controller.enqueue(sse.subarray(offset, offset += 512));
      },
    });

    let seen = null;
    const out = pipeWithDisconnect({ body: upstream }, new TransformStream(), ctrl, {
      onAbortTerminal: (message) => { seen = message; return buildStreamErrorBytes(504, message, FORMATS.OPENAI); },
      stallTimeoutMs: 1000,
      maxDurationMs: 5000,
      inspectChunk: createToolArgsLoopGuard(CONFIG),
    });

    const reader = out.getReader();
    let text = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    expect(seen).toMatch(/^tool call arguments repeat in a loop/);
    expect(text).toContain("data: [DONE]");
    expect(offset).toBeLessThan(sse.length);
  });
});
