import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("server-only", () => ({}));

// Capture the chat.completions.create call + control its response. One mock
// serves both clients; which client was asked is recorded separately.
const { mockCreate, clientUsed, fakeClient } = vi.hoisted(() => {
  const mockCreate = vi.fn();
  const clientUsed = vi.fn();
  const fakeClient = (name: string) => () => {
    clientUsed(name);
    return { chat: { completions: { create: (...a: unknown[]) => mockCreate(...a) } } };
  };
  return { mockCreate, clientUsed, fakeClient };
});
vi.mock("@/features/common/services/openai", () => ({
  OpenAIMiniInstance: fakeClient("mini"),
  OpenAIV1Instance: fakeClient("v1"),
  OpenAIV1ReasoningInstance: fakeClient("v1-reasoning"),
}));

import { ChatApiTitleAndIntent } from "../chat-api-text";

/** The body that goes on the wire: the request options carry the whole body. */
const wireBody = (call = 0) =>
  (mockCreate.mock.calls[call][1] as { body: Record<string, unknown> }).body;
import { MODEL_CONFIGS } from "../../models";

function reply(content: string) {
  return { choices: [{ message: { content } }] };
}

const savedLuna = MODEL_CONFIGS["gpt-6-luna"].deploymentName;

beforeEach(() => {
  vi.clearAllMocks();
  // Default for the parsing tests: no GPT-6 Luna deployment, the mini path.
  (MODEL_CONFIGS["gpt-6-luna"] as { deploymentName?: string }).deploymentName = undefined;
});

afterEach(() => {
  (MODEL_CONFIGS["gpt-6-luna"] as { deploymentName?: string }).deploymentName = savedLuna;
});

describe("ChatApiTitleAndIntent", () => {
  it("parses a clean JSON object", async () => {
    mockCreate.mockResolvedValue(reply('{"title":"Fix my test","intent":"coding"}'));
    const r = await ChatApiTitleAndIntent("help with NUnit");
    expect(r).toEqual({ title: "Fix my test", intent: "coding" });
  });

  it("tolerates code fences / surrounding prose", async () => {
    mockCreate.mockResolvedValue(
      reply('Sure!\n```json\n{"title":"Translate doc","intent":"translation"}\n```'),
    );
    const r = await ChatApiTitleAndIntent("translate this");
    expect(r.title).toBe("Translate doc");
    expect(r.intent).toBe("translation");
  });

  it("falls back to general for an unknown intent value", async () => {
    mockCreate.mockResolvedValue(reply('{"title":"Whatever","intent":"banana"}'));
    const r = await ChatApiTitleAndIntent("x");
    expect(r.intent).toBe("general");
  });

  it("clamps the title to 40 chars and strips quotes/colons", async () => {
    const long = "A".repeat(60);
    mockCreate.mockResolvedValue(reply(`{"title":"${long}: \\"x\\"","intent":"general"}`));
    const r = await ChatApiTitleAndIntent("x");
    expect(r.title.length).toBeLessThanOrEqual(40);
    expect(r.title).not.toMatch(/["':]/);
  });

  it("returns safe defaults on malformed (non-JSON) output", async () => {
    mockCreate.mockResolvedValue(reply("totally not json"));
    const r = await ChatApiTitleAndIntent("x");
    expect(r).toEqual({ title: "", intent: "general" });
  });

  it("returns safe defaults when the API call throws (never blocks the chat)", async () => {
    mockCreate.mockRejectedValue(new Error("boom"));
    const r = await ChatApiTitleAndIntent("x");
    expect(r).toEqual({ title: "", intent: "general" });
  });

  it("truncates the user prompt to 300 chars before sending", async () => {
    mockCreate.mockResolvedValue(reply('{"title":"t","intent":"general"}'));
    await ChatApiTitleAndIntent("B".repeat(1000));
    const body = mockCreate.mock.calls[0][0] as {
      messages: { content: { text: string }[] }[];
    };
    const sent = body.messages[0].content[0].text;
    const match = sent.match(/USERPROMPT: (B+)$/);
    expect(match).toBeTruthy();
    expect(match![1].length).toBe(300);
  });
});

describe("ChatApiTitleAndIntent — which model writes the title", () => {
  it("sends reasoning effort none and 24h cache retention when GPT-6 Luna is deployed", async () => {
    (MODEL_CONFIGS["gpt-6-luna"] as { deploymentName?: string }).deploymentName = "luna-dep";
    mockCreate.mockResolvedValue(reply('{"title":"t","intent":"general"}'));
    await ChatApiTitleAndIntent("x");
    // The deployment-route client: the v1 client 404s on Chat Completions.
    expect(clientUsed).toHaveBeenCalledWith("mini");
    expect(clientUsed).not.toHaveBeenCalledWith("v1");
    const body = wireBody();
    expect(body.model).toBe("");
    expect(body.reasoning_effort).toBe("none");
    expect(body.prompt_cache_retention).toBe("24h");
    // The SDK-typed parameters agree with the wire body on what they carry.
    const params = mockCreate.mock.calls[0][0] as Record<string, unknown>;
    expect(params).not.toHaveProperty("reasoning_effort");
    expect(params.messages).toEqual(body.messages);
  });

  it("sends no effort to the mini deployment when GPT-6 Luna is not deployed", async () => {
    mockCreate.mockResolvedValue(reply('{"title":"t","intent":"general"}'));
    await ChatApiTitleAndIntent("x");
    expect(clientUsed).toHaveBeenCalledWith("mini");
    expect(clientUsed).not.toHaveBeenCalledWith("v1");
    const body = wireBody();
    expect(body.model).toBe("");
    expect(body).not.toHaveProperty("reasoning_effort");
    expect(body.prompt_cache_retention).toBe("24h");
  });
});
