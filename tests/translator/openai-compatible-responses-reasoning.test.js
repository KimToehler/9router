// An OpenAI Compatible node with apiType "responses" posts to the upstream
// /responses endpoint. The Responses API nests effort as reasoning:{effort};
// a top-level Chat-style reasoning_effort is rejected by OpenAI with
// 400 "Unsupported parameter: 'reasoning_effort'". The node used to resolve
// the Chat thinking format from the model's capabilities and so sent exactly
// that field whenever the client asked for any effort.
import { describe, it, expect } from "vitest";
import "./registerAll.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const RESPONSES_NODE = "openai-compatible-responses-test";
const CHAT_NODE = "openai-compatible-chat-test";
const MODEL = "gpt-6.1-sol";

const tool = {
  type: "function",
  name: "probe",
  description: "Report the requested integer.",
  parameters: { type: "object", properties: { value: { type: "integer" } }, required: ["value"] },
};

const translate = (sourceFormat, targetFormat, body, provider) =>
  translateRequest(sourceFormat, targetFormat, MODEL, structuredClone(body), true, null, provider);

describe("OpenAI Compatible Responses node sends Responses-shaped reasoning", () => {
  it("Responses client: reasoning.effort stays nested, no top-level reasoning_effort", () => {
    const out = translate(
      FORMATS.OPENAI_RESPONSES,
      FORMATS.OPENAI_RESPONSES,
      { model: MODEL, input: [{ role: "user", content: "hi" }], tools: [tool], reasoning: { effort: "high" } },
      RESPONSES_NODE,
    );
    expect(out.reasoning_effort).toBeUndefined();
    expect(out.reasoning?.effort).toBe("high");
  });

  it("Chat client: reasoning_effort becomes reasoning.effort on the Responses wire", () => {
    const out = translate(
      FORMATS.OPENAI,
      FORMATS.OPENAI_RESPONSES,
      { model: MODEL, messages: [{ role: "user", content: "hi" }], reasoning_effort: "xhigh" },
      RESPONSES_NODE,
    );
    expect(out.reasoning_effort).toBeUndefined();
    expect(out.reasoning?.effort).toBe("xhigh");
  });

  it("effort none omits reasoning instead of sending a Chat-style none", () => {
    const out = translate(
      FORMATS.OPENAI_RESPONSES,
      FORMATS.OPENAI_RESPONSES,
      { model: MODEL, input: [{ role: "user", content: "hi" }], reasoning: { effort: "none" } },
      RESPONSES_NODE,
    );
    expect(out.reasoning_effort).toBeUndefined();
    expect(out.reasoning).toBeUndefined();
  });

  it("Chat node keeps top-level reasoning_effort (control)", () => {
    const out = translate(
      FORMATS.OPENAI,
      FORMATS.OPENAI,
      { model: MODEL, messages: [{ role: "user", content: "hi" }], reasoning_effort: "high" },
      CHAT_NODE,
    );
    expect(out.reasoning_effort).toBe("high");
    expect(out.reasoning).toBeUndefined();
  });
});
