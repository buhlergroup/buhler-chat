import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";

vi.mock("@/features/common/services/logger", () => ({ logDebug: vi.fn(), logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }));
vi.mock("./azure-blob-store", () => ({ getAgentWorkspaceLeases: vi.fn(), getAgentWorkspaceStore: vi.fn() }));
vi.mock("../chat-image-service", () => ({ GetImageFromStore: vi.fn() }));
vi.mock("../chat-api/persist-assistant", () => ({ friendlyErrorMessage: () => "error" }));

import { MODEL_CONFIGS } from "../models";
import { builtinFileToolNames, copilotReasoningEffort } from "./copilot-session";

const IDS = ["gpt-6.2-sol", "claude-sonnet-5-5", "DeepSeek-V4-Pro", "Kimi-K3.1-Pro", "grok-4.3"] as const;
const saved = new Map<string, string | undefined>();

beforeAll(() => {
  for (const id of IDS) {
    saved.set(id, MODEL_CONFIGS[id].deploymentName);
    (MODEL_CONFIGS[id] as { deploymentName?: string }).deploymentName = `deploy-${id}`;
  }
});
afterAll(() => {
  for (const [id, name] of saved) (MODEL_CONFIGS as Record<string, { deploymentName?: string }>)[id].deploymentName = name;
});

describe("chat-page.unit.copilot-session.file-tools — the built-in file tools follow the runtime", () => {
  it("gives a Responses-API (azure) model apply_patch", () => {
    expect(builtinFileToolNames("gpt-6.2-sol")).toEqual(["view", "apply_patch"]);
  });

  it("gives Claude and the Chat Completions (foundry) models create / edit, never apply_patch", () => {
    for (const id of ["claude-sonnet-5-5", "DeepSeek-V4-Pro", "Kimi-K3.1-Pro", "grok-4.3"] as const) {
      expect(builtinFileToolNames(id), id).toEqual(["view", "create", "edit"]);
    }
  });
});

describe("chat-page.unit.copilot-session.reasoning-effort — no effort for a model that does not reason", () => {
  it("drops the effort for Kimi K3.1 Pro, DeepSeek, Grok and GPT-6 Luna", () => {
    // The route resolves "low" for every turn; these models answer HTTP 400
    // "Unsupported parameter: 'reasoning.effort'" (measured on Kimi K3.1 Pro).
    for (const id of ["Kimi-K3.1-Pro", "DeepSeek-V4-Pro", "grok-4.3", "gpt-6-luna"] as const) {
      expect(copilotReasoningEffort(id, "low"), id).toBeUndefined();
    }
  });

  it("keeps the effort for a reasoning model (negative)", () => {
    expect(copilotReasoningEffort("gpt-6.2-sol", "high")).toBe("high");
    expect(copilotReasoningEffort("claude-sonnet-5-5", "xhigh")).toBe("xhigh");
    expect(copilotReasoningEffort("claude-opus-5-5", undefined)).toBeUndefined();
  });
});
