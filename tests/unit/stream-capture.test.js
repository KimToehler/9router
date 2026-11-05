import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { withStreamCapture } from "../../open-sse/utils/streamCapture.js";

const enc = new TextEncoder();

function upstreamOf(parts, { failWith } = {}) {
  const queue = [...parts];
  return new Response(new ReadableStream({
    pull(controller) {
      if (queue.length) controller.enqueue(enc.encode(queue.shift()));
      else if (failWith) controller.error(failWith);
      else controller.close();
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function drain(response) {
  const reader = response.body.getReader();
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return { text };
      text += new TextDecoder().decode(value);
    }
  } catch (error) {
    return { text, error };
  }
}

function capture(response, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-capture-"));
  let resolveWritten;
  const written = new Promise((r) => { resolveWritten = r; });
  const wrapped = withStreamCapture(response, { provider: "codex", model: "gpt/x", startTime: Date.now() - 1000 }, {
    dir, onWritten: resolveWritten, ...options,
  });
  return { wrapped, written, dir };
}

describe("withStreamCapture", () => {
  it("passes bytes through and writes head, elision marker and tail of a long stream", async () => {
    const { wrapped, written } = capture(upstreamOf(["aaaa", "bbbb", "cccc", "dddd"]), { afterMs: 500, headBytes: 4, tailBytes: 6 });

    const { text } = await drain(wrapped);
    expect(text).toBe("aaaabbbbccccdddd");

    const content = fs.readFileSync(await written, "utf8");
    expect(content).toMatch(/^: 9router-capture provider=codex model=gpt\/x .*chunks=4 bytes=16 end="eof"/);
    expect(content).toContain("aaaa\n: 9router-capture elided 8 bytes\n\ndddd");
    expect(content).not.toContain("bbbb");
  });

  it("records the upstream error as the end reason and still propagates it", async () => {
    const { wrapped, written } = capture(upstreamOf(["data: tok\n\n"], { failWith: new Error("aborted") }), { afterMs: 500 });

    const { text, error } = await drain(wrapped);
    expect(text).toBe("data: tok\n\n");
    expect(error?.message).toBe("aborted");
    expect(fs.readFileSync(await written, "utf8")).toContain('end="error: aborted"');
  });

  it("writes nothing for a stream shorter than the threshold", async () => {
    const { wrapped, dir } = capture(upstreamOf(["data: tok\n\n"]), { afterMs: 60_000 });

    await drain(wrapped);
    await new Promise((r) => setTimeout(r, 50));
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
