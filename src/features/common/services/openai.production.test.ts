// @vitest-environment node
import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("./azure-default-credential", () => ({
  getAzureCognitiveServicesTokenProvider: vi.fn(() => async () => "token"),
}));

import { createProductionOpenAIMini } from "./openai.production";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("common.unit.openai-production.title-client — the thread title client", () => {
  it("targets the GPT-6 Luna deployment on the deployment route when it is deployed", () => {
    vi.stubEnv("AZURE_OPENAI_API_INSTANCE_NAME", "example");
    vi.stubEnv("AZURE_OPENAI_API_KEY", "test-key");
    vi.stubEnv("AZURE_OPENAI_API_GPT6_LUNA_DEPLOYMENT_NAME", "luna-dep");
    vi.stubEnv("AZURE_OPENAI_API_MINI_DEPLOYMENT_NAME", "mini-dep");
    const client = createProductionOpenAIMini();
    // The SDK puts /deployments/<name> in front of each Chat Completions path.
    expect(client.baseURL).toBe("https://example.openai.azure.com/openai");
    expect(client.deploymentName).toBe("luna-dep");
  });

  it("falls back to the mini deployment when GPT-6 Luna is not deployed", () => {
    vi.stubEnv("AZURE_OPENAI_API_INSTANCE_NAME", "example");
    vi.stubEnv("AZURE_OPENAI_API_KEY", "test-key");
    vi.stubEnv("AZURE_OPENAI_API_GPT6_LUNA_DEPLOYMENT_NAME", "");
    vi.stubEnv("AZURE_OPENAI_API_MINI_DEPLOYMENT_NAME", "mini-dep");
    const client = createProductionOpenAIMini();
    expect(client.deploymentName).toBe("mini-dep");
  });
});
