import { describe, it, expect, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/features/common/services/logger", () => ({
  logError: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
  logDebug: vi.fn(),
}));

import {
  clampReasoningEffort,
  LEGACY_MODEL_ALIASES,
  MODEL_CONFIGS,
  normalizeChatModelId,
  resolveDefaultModel,
  withNormalizedSelectedModel,
  type ChatModel,
} from "./models";

/** The models the app keeps. Everything else is retired. */
const CURRENT_MODELS: ReadonlyArray<ChatModel> = [
  "gpt-6.2-sol",
  "gpt-6-luna",
  "DeepSeek-V4-Pro",
  "Kimi-K3.1-Pro",
  "grok-4.3",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
];

/** Retired id -> the model it must resolve to. */
const EXPECTED: ReadonlyArray<[string, ChatModel]> = [
  // OpenAI, small or cheap tier -> GPT-6 Luna
  ["gpt-5.6-luna", "gpt-6-luna"],
  ["gpt-5.4-mini", "gpt-6-luna"],
  ["gpt-5-mini", "gpt-6-luna"],
  ["gpt-5-nano", "gpt-6-luna"],
  ["gpt-4.1-mini", "gpt-6-luna"],
  ["gpt-4.1-nano", "gpt-6-luna"],
  ["gpt-4o-mini", "gpt-6-luna"],
  ["o4-mini", "gpt-6-luna"],
  ["o3-mini", "gpt-6-luna"],
  ["o1-mini", "gpt-6-luna"],
  // OpenAI, every other chat model -> GPT-6.2 Sol
  ["gpt-6.1-sol", "gpt-6.2-sol"],
  ["gpt-6-sol", "gpt-6.2-sol"],
  ["gpt-5.6-sol", "gpt-6.2-sol"],
  ["gpt-5.6-terra", "gpt-6.2-sol"],
  ["gpt-5.5", "gpt-6.2-sol"],
  ["gpt-5.4", "gpt-6.2-sol"],
  ["gpt-5.3-chat", "gpt-6.2-sol"],
  ["gpt-5.2", "gpt-6.2-sol"],
  ["gpt-5.1", "gpt-6.2-sol"],
  ["gpt-5", "gpt-6.2-sol"],
  ["gpt-5-chat", "gpt-6.2-sol"],
  ["gpt-5-pro", "gpt-6.2-sol"],
  ["gpt-4.1", "gpt-6.2-sol"],
  ["gpt-4o", "gpt-6.2-sol"],
  ["gpt-4", "gpt-6.2-sol"],
  ["o3", "gpt-6.2-sol"],
  ["o3-pro", "gpt-6.2-sol"],
  ["o1", "gpt-6.2-sol"],
  ["o1-preview", "gpt-6.2-sol"],
  ["computer-use-preview", "gpt-6.2-sol"],
  ["gpt-image-1", "gpt-6.2-sol"],
  // Claude Sonnet and Haiku -> Sonnet 5.5
  ["claude-sonnet-5", "claude-sonnet-5-5"],
  ["claude-sonnet-4-6", "claude-sonnet-5-5"],
  ["claude-sonnet-4-6-2", "claude-sonnet-5-5"],
  ["claude-sonnet-4-5", "claude-sonnet-5-5"],
  ["claude-haiku-4-5", "claude-sonnet-5-5"],
  // Claude Opus and Fable -> Opus 5.5
  ["claude-opus-4-8", "claude-opus-5-5"],
  ["claude-opus-4-6", "claude-opus-5-5"],
  ["claude-opus-4-5", "claude-opus-5-5"],
  ["claude-fable-5", "claude-opus-5-5"],
  // Kimi -> Kimi K3.1 Pro
  ["Kimi-K2.6", "Kimi-K3.1-Pro"],
  ["Kimi-K2.5", "Kimi-K3.1-Pro"],
];

describe("chat-page.unit.models.retirement — only the current models remain", () => {
  it("MODEL_CONFIGS holds exactly the current models", () => {
    expect(Object.keys(MODEL_CONFIGS).sort()).toEqual([...CURRENT_MODELS].sort());
  });

  it("keeps only gpt-6.2-sol and gpt-6-luna on the Azure OpenAI provider", () => {
    const azure = Object.values(MODEL_CONFIGS)
      .filter((c) => (c.provider ?? "azure") === "azure")
      .map((c) => c.id)
      .sort();
    expect(azure).toEqual(["gpt-6-luna", "gpt-6.2-sol"]);
  });

  it("keeps only claude-opus-5-5 and claude-sonnet-5-5 on the Anthropic provider", () => {
    const anthropic = Object.values(MODEL_CONFIGS)
      .filter((c) => c.provider === "anthropic")
      .map((c) => c.id)
      .sort();
    expect(anthropic).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
  });
});

describe("chat-page.unit.models.retirement-map — every retired id resolves to its replacement", () => {
  it.each(EXPECTED)("%s -> %s", (retired, target) => {
    expect(normalizeChatModelId(retired)).toBe(target);
  });

  it("the table and LEGACY_MODEL_ALIASES name the same ids", () => {
    expect(Object.keys(LEGACY_MODEL_ALIASES).sort()).toEqual(
      EXPECTED.map(([retired]) => retired).sort(),
    );
  });

  it("every alias target is a current model and no alias source is one", () => {
    for (const [retired, target] of Object.entries(LEGACY_MODEL_ALIASES)) {
      expect(CURRENT_MODELS, `${retired} -> ${target}`).toContain(target);
      expect(Object.prototype.hasOwnProperty.call(MODEL_CONFIGS, retired), retired).toBe(false);
    }
  });

  it("leaves every current id unchanged (negative)", () => {
    for (const id of CURRENT_MODELS) expect(normalizeChatModelId(id)).toBe(id);
  });

  it("a stored thread on gpt-6.1-sol reads as gpt-6.2-sol, without changing the stored row", () => {
    const stored = { id: "t1", selectedModel: "gpt-6.1-sol" };
    expect(withNormalizedSelectedModel(stored).selectedModel).toBe("gpt-6.2-sol");
    expect(stored.selectedModel).toBe("gpt-6.1-sol");
  });

  it("DEFAULT_MODEL_ID that names a retired model keeps its intent", () => {
    // No deployments in the unit-test environment, so the honoured value is
    // the mapped id itself.
    expect(resolveDefaultModel("gpt-5.6-terra")).toBe("gpt-6.2-sol");
    expect(resolveDefaultModel("claude-sonnet-5")).toBe("claude-sonnet-5-5");
  });
});

describe("chat-page.unit.models.retirement-effort — a stored effort stays valid on the target", () => {
  it("maps an effort the target rejects to the nearest one it takes", () => {
    // gpt-5.5 / gpt-5.6 threads could store "none"; GPT-6.2 Sol rejects it.
    expect(clampReasoningEffort(normalizeChatModelId("gpt-5.6-sol") as ChatModel, "none")).toBe("low");
    // "minimal" (GPT-5.4 and older) maps to "low" on GPT-6.2 Sol and Claude.
    expect(clampReasoningEffort(normalizeChatModelId("gpt-5.4") as ChatModel, "minimal")).toBe("low");
    expect(clampReasoningEffort(normalizeChatModelId("claude-sonnet-5") as ChatModel, "minimal")).toBe("low");
  });

  it("keeps an effort the target takes", () => {
    expect(clampReasoningEffort(normalizeChatModelId("gpt-5.6-terra") as ChatModel, "high")).toBe("high");
    expect(clampReasoningEffort(normalizeChatModelId("gpt-5.5") as ChatModel, "xhigh")).toBe("xhigh");
    expect(clampReasoningEffort(normalizeChatModelId("claude-opus-4-8") as ChatModel, "max")).toBe("max");
  });
});

describe("chat-page.unit.models.new-models — Claude Sonnet 5.5 and Kimi K3.1 Pro", () => {
  it("Claude Sonnet 5.5: anthropic seam, list price, 1M context, efforts low..max", () => {
    const c = MODEL_CONFIGS["claude-sonnet-5-5"];
    expect(c.provider).toBe("anthropic");
    expect(c.family).toBe("claude");
    expect(c.pricing).toMatchObject({
      inputPerMillion: 2.0,
      outputPerMillion: 10.0,
      cachedInputPerMillion: 0.1,
      cacheWritePerMillion: 2.5,
    });
    expect(c.contextWindow).toBe(1000000);
    expect(c.maxOutputTokens).toBe(16000);
    expect(c.supportedReasoningEfforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(c.capabilities).toEqual(["vision", "webSearch"]);
  });

  it("Kimi K3.1 Pro: foundry seam, azure on the Copilot path, Azure price, 1M context, no image input, not a hard-cap target", () => {
    const c = MODEL_CONFIGS["Kimi-K3.1-Pro"];
    expect(c.provider).toBe("foundry");
    expect(c.pricing).toMatchObject({
      inputPerMillion: 2.3,
      outputPerMillion: 11.5,
      cachedInputPerMillion: 0.23,
    });
    expect(c.contextWindow).toBe(1048576);
    expect(c.copilotProvider).toBe("azure");
    expect(c.capabilities ?? []).not.toContain("vision");
    expect(c.hardCapEligible).toBeFalsy();
  });
});
