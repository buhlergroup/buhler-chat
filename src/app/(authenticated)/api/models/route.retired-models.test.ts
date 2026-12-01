import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";

// The real MODEL_CONFIGS: this test proves what the picker offers after the
// model retirement, with every remaining model deployed.
vi.mock("@/features/common/services/logger", () => ({
  logError: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
  logDebug: vi.fn(),
}));
vi.mock("@/features/auth-page/helpers", () => ({
  userHashedId: vi.fn(async () => "user-hash"),
}));
vi.mock("@/features/common/services/budget-service", () => ({
  CheckUserBudget: vi.fn(async () => ({ exceeded: false })),
}));

import { NextRequest } from "next/server";
import { MODEL_CONFIGS } from "@/features/chat-page/chat-services/models";
import { GET } from "./route";

const saved = new Map<string, string | undefined>();

beforeAll(() => {
  for (const [id, config] of Object.entries(MODEL_CONFIGS)) {
    saved.set(id, config.deploymentName);
    (config as { deploymentName?: string }).deploymentName = `deploy-${id}`;
  }
});

afterAll(() => {
  for (const [id, name] of saved) {
    (MODEL_CONFIGS as Record<string, { deploymentName?: string }>)[id].deploymentName = name;
  }
});

describe("api.unit.models.copilot — on the Copilot runtime the picker offers only models it can serve", () => {
  it("hides the Foundry models when the Foundry endpoint is not configured", async () => {
    const saved = { runtime: process.env.AGENT_RUNTIME, inst: process.env.AZURE_OPENAI_API_INSTANCE_NAME, base: process.env.FOUNDRY_OPENAI_BASE_URL, key: process.env.FOUNDRY_API_KEY };
    process.env.AGENT_RUNTIME = "copilot";
    process.env.AZURE_OPENAI_API_INSTANCE_NAME = "example";
    delete process.env.FOUNDRY_OPENAI_BASE_URL;
    delete process.env.FOUNDRY_API_KEY;
    try {
      const body = await (await GET(new NextRequest("http://localhost/api/models"))).json();
      expect([...body.availableModelIds].sort()).toEqual(
        ["claude-opus-5-5", "claude-sonnet-5-5", "gpt-6-luna", "gpt-6.2-sol"].sort(),
      );
      process.env.FOUNDRY_OPENAI_BASE_URL = "https://foundry.example/openai/v1";
      process.env.FOUNDRY_API_KEY = "k";
      const withFoundry = await (await GET(new NextRequest("http://localhost/api/models"))).json();
      expect(withFoundry.availableModelIds).toEqual(expect.arrayContaining(["DeepSeek-V4-Pro", "Kimi-K3.1-Pro", "grok-4.3"]));
    } finally {
      for (const [k, v] of Object.entries({ AGENT_RUNTIME: saved.runtime, AZURE_OPENAI_API_INSTANCE_NAME: saved.inst, FOUNDRY_OPENAI_BASE_URL: saved.base, FOUNDRY_API_KEY: saved.key })) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe("api.unit.models.retired — the picker offers only the remaining models", () => {
  it("lists the two OpenAI, two Claude and three Foundry models, nothing retired", async () => {
    const res = await GET(new NextRequest("http://localhost/api/models"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect([...body.availableModelIds].sort()).toEqual(
      [
        "DeepSeek-V4-Pro",
        "Kimi-K3.1-Pro",
        "claude-opus-5-5",
        "claude-sonnet-5-5",
        "gpt-6-luna",
        "gpt-6.2-sol",
        "grok-4.3",
      ].sort(),
    );
    for (const retired of ["gpt-6.1-sol", "gpt-6-sol", "gpt-5.6-terra", "gpt-5.5", "claude-sonnet-5", "claude-opus-4-8", "Kimi-K2.6"]) {
      expect(body.availableModelIds).not.toContain(retired);
    }
  });
});
