// Opt-in diagnostic capture of long-running upstream streams (STREAM_CAPTURE_AFTER_MS).
// Records only the upstream response bytes — never the request body or any headers —
// and writes them once the stream ends, if it ran at least the configured duration.
// Fail-open: a capture error is logged and never affects the stream.

import fs from "node:fs/promises";
import path from "node:path";
import { STREAM_CAPTURE_AFTER_MS, STREAM_CAPTURE_HEAD_BYTES, STREAM_CAPTURE_TAIL_BYTES } from "../config/runtimeConfig.js";
import { getWritableDataDir } from "./writableDataDir.js";

const safeName = (s) => String(s || "unknown").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);

async function writeCapture(dir, meta, head, tail, elidedBytes) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${new Date(meta.startTime).toISOString().replace(/[:.]/g, "-")}_${safeName(meta.provider)}_${safeName(meta.model)}.sse`);
  const header = `: 9router-capture provider=${meta.provider} model=${meta.model} started=${new Date(meta.startTime).toISOString()} durationMs=${meta.durationMs} chunks=${meta.chunks} bytes=${meta.bytes} end=${JSON.stringify(meta.end)}\n\n`;
  const gap = elidedBytes > 0 ? [Buffer.from(`\n: 9router-capture elided ${elidedBytes} bytes\n\n`)] : [];
  await fs.writeFile(file, Buffer.concat([Buffer.from(header), ...head, ...gap, ...tail]), { mode: 0o600 });
  return file;
}

/**
 * Wrap a provider response so its body is recorded while it streams through.
 * Returns the response unchanged when capture is off.
 *
 * @param {Response} response - Upstream response
 * @param {object} meta - { provider, model, startTime } (startTime = upstream dispatch)
 * @param {object} [options] - Overrides for tests: afterMs, headBytes, tailBytes, dir, onWritten
 */
export function withStreamCapture(response, meta, options = {}) {
  const afterMs = options.afterMs ?? STREAM_CAPTURE_AFTER_MS;
  if (!afterMs || !response?.body) return response;
  const headCap = options.headBytes ?? STREAM_CAPTURE_HEAD_BYTES;
  const tailCap = options.tailBytes ?? STREAM_CAPTURE_TAIL_BYTES;
  const startTime = meta.startTime ?? Date.now();

  const head = [];
  const tail = [];
  let headBytes = 0;
  let tailBytes = 0;
  let totalBytes = 0;
  let chunks = 0;
  let finished = false;

  const record = (value) => {
    let chunk = typeof value === "string" ? Buffer.from(value) : value;
    chunks++;
    totalBytes += chunk.byteLength;
    if (headBytes < headCap) {
      const part = chunk.subarray(0, headCap - headBytes);
      head.push(Buffer.from(part));
      headBytes += part.byteLength;
      if (part.byteLength === chunk.byteLength) return;
      chunk = chunk.subarray(part.byteLength);
    }
    tail.push(Buffer.from(chunk));
    tailBytes += chunk.byteLength;
    while (tailBytes > tailCap && tail.length > 1) tailBytes -= tail.shift().byteLength;
  };

  const finish = (end) => {
    if (finished) return;
    finished = true;
    const durationMs = Date.now() - startTime;
    if (durationMs < afterMs) return;
    const dir = options.dir ?? path.join(getWritableDataDir(), "stream-captures");
    const elidedBytes = totalBytes - headBytes - tailBytes;
    writeCapture(dir, { ...meta, startTime, durationMs, chunks, bytes: totalBytes, end }, head, tail, elidedBytes)
      .then((file) => { console.warn(`[STREAM] capture written: ${file} (${durationMs}ms, ${totalBytes}B, end=${end})`); options.onWritten?.(file); })
      .catch((err) => console.warn(`[STREAM] capture failed: ${err?.message || err}`));
  };

  const reader = response.body.getReader();
  const body = new ReadableStream({
    async pull(controller) {
      let result;
      try {
        result = await reader.read();
      } catch (error) {
        finish(`error: ${error?.message || error}`);
        controller.error(error);
        return;
      }
      if (result.done) {
        finish("eof");
        controller.close();
        return;
      }
      record(result.value);
      controller.enqueue(result.value);
    },
    cancel(reason) {
      finish(`cancelled: ${reason?.message || reason || ""}`);
      return reader.cancel(reason);
    }
  });

  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
