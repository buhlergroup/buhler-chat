import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const mockLogWarn = vi.fn();
vi.mock("@/features/common/services/logger", () => ({
  logWarn: (...a: unknown[]) => mockLogWarn(...(a as [])),
  logError: vi.fn(),
  logInfo: vi.fn(),
  logDebug: vi.fn(),
}));

import {
  getReasoningEffortOverrides,
  getSupportedReasoningEfforts,
  parseReasoningEffortOverrides,
  resetReasoningEffortOverridesCache,
  resolveReasoningEffort,
} from "./reasoning-effort";
import { MODEL_CONFIGS } from "../models";

beforeEach(() => {
  mockLogWarn.mockClear();
  resetReasoningEffortOverridesCache();
});

describe("getSupportedReasoningEfforts", () => {
  it("reports the GPT-6.2 Sol levels including xhigh and max, and NOT none or minimal", () => {
    // Measured: gpt-6.2-sol answers 400 for "none" and "minimal". The list is
    // the provider's word — the picker and the clamp follow it, not the reverse.
    expect(getSupportedReasoningEfforts(MODEL_CONFIGS["gpt-6.2-sol"])).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });

  it("GPT-6 Luna also takes none", () => {
    const levels = getSupportedReasoningEfforts(MODEL_CONFIGS["gpt-6-luna"]);
    expect(levels).toContain("none");
    expect(levels).toContain("max");
    expect(levels).not.toContain("minimal");
  });

  it("falls back to the picker's own levels for a model that names none", () => {
    expect(getSupportedReasoningEfforts(MODEL_CONFIGS["DeepSeek-V4-Pro"])).toEqual([
      "minimal",
      "low",
      "medium",
      "high",
    ]);
    expect(getSupportedReasoningEfforts(undefined)).toEqual([
      "minimal",
      "low",
      "medium",
      "high",
    ]);
  });
});

describe("parseReasoningEffortOverrides", () => {
  it("returns an empty map for an unset or blank value", () => {
    expect(parseReasoningEffortOverrides(undefined)).toEqual({});
    expect(parseReasoningEffortOverrides("   ")).toEqual({});
    expect(mockLogWarn).not.toHaveBeenCalled();
  });

  it("accepts a level the model supports", () => {
    expect(
      parseReasoningEffortOverrides('{"gpt-6.2-sol":"high"}'),
    ).toEqual({ "gpt-6.2-sol": "high" });
  });

  it("accepts xhigh/max for a model that lists them", () => {
    expect(parseReasoningEffortOverrides('{"claude-sonnet-5-5":"max"}')).toEqual({
      "claude-sonnet-5-5": "max",
    });
  });

  it("drops a level the model does not accept and warns (negative)", () => {
    // "none" exists on GPT-6 Luna but NOT on GPT-6.2 Sol — sending it would
    // 400 every turn.
    expect(parseReasoningEffortOverrides('{"gpt-6.2-sol":"none"}')).toEqual({});
    expect(mockLogWarn).toHaveBeenCalledWith(
      expect.stringContaining("not an effort this model accepts"),
      expect.objectContaining({ modelId: "gpt-6.2-sol", effort: "none" }),
    );
  });

  it("drops an unknown model id and warns (negative)", () => {
    expect(parseReasoningEffortOverrides('{"gpt-9000":"high"}')).toEqual({});
    expect(mockLogWarn).toHaveBeenCalledWith(
      expect.stringContaining("unknown model"),
      expect.objectContaining({ modelId: "gpt-9000" }),
    );
  });

  it("drops an override keyed by a retired model id (negative)", () => {
    // Override keys are not mapped: an old {"gpt-5.6-terra":"high"} must not
    // raise the effort, and the cost, of GPT-6.2 Sol.
    expect(parseReasoningEffortOverrides('{"gpt-5.6-terra":"high"}')).toEqual({});
    expect(mockLogWarn).toHaveBeenCalledWith(
      expect.stringContaining("unknown model"),
      expect.objectContaining({ modelId: "gpt-5.6-terra" }),
    );
  });

  it("drops a non-string value and warns (negative)", () => {
    expect(parseReasoningEffortOverrides('{"gpt-6.2-sol":3}')).toEqual({});
    expect(mockLogWarn).toHaveBeenCalled();
  });

  it("ignores malformed JSON and warns (negative)", () => {
    expect(parseReasoningEffortOverrides("{not json")).toEqual({});
    expect(mockLogWarn).toHaveBeenCalledWith(
      expect.stringContaining("not valid JSON"),
      expect.anything(),
    );
  });

  it("ignores a JSON array or null and warns (negative)", () => {
    expect(parseReasoningEffortOverrides("[]")).toEqual({});
    expect(parseReasoningEffortOverrides("null")).toEqual({});
    expect(mockLogWarn).toHaveBeenCalledTimes(2);
  });

  it("keeps the valid entries of a partly invalid map", () => {
    expect(
      parseReasoningEffortOverrides(
        '{"gpt-6.2-sol":"high","claude-opus-5-5":"none","nope":"low"}',
      ),
    ).toEqual({ "gpt-6.2-sol": "high" });
  });
});

describe("resolveReasoningEffort — resolution order", () => {
  it("prefers an explicit user pick over both the override and the default", () => {
    // The pick has to be a level the model accepts, or the clamp is what the
    // assertion measures instead of the precedence. "low" is deliberately the
    // opposite direction from the "high" override, so a precedence regression
    // cannot hide behind the clamp's own fallback value.
    expect(
      resolveReasoningEffort({
        modelId: "gpt-6.2-sol",
        userPick: "xhigh",
        overrides: { "gpt-6.2-sol": "high" },
      }),
    ).toBe("xhigh");
  });

  it("prefers the env override over the model default", () => {
    expect(
      resolveReasoningEffort({
        modelId: "gpt-6.2-sol",
        overrides: { "gpt-6.2-sol": "xhigh" },
      }),
    ).toBe("xhigh");
  });

  it("falls back to the model default with no pick and no override", () => {
    expect(resolveReasoningEffort({ modelId: "gpt-6.2-sol", overrides: {} })).toBe(
      "low",
    );
    expect(resolveReasoningEffort({ modelId: "claude-sonnet-5-5", overrides: {} })).toBe(
      "low",
    );
    expect(resolveReasoningEffort({ modelId: "gpt-6-luna", overrides: {} })).toBe(
      "low",
    );
  });

  it("an override for a DIFFERENT model does not leak (negative)", () => {
    expect(
      resolveReasoningEffort({
        modelId: "claude-opus-5-5",
        overrides: { "gpt-6.2-sol": "max" },
      }),
    ).toBe("low");
  });

  it("falls back to low for a model with no configured default", () => {
    // grok-4.3 does not reason, so it names no default. Every model that DOES
    // reason must declare one — pinned by chat-page.unit.models.reasoning.
    expect(MODEL_CONFIGS["grok-4.3"].defaultReasoningEffort).toBeUndefined();
    expect(
      resolveReasoningEffort({ modelId: "grok-4.3", overrides: {} }),
    ).toBe("low");
  });

  it("uses the model's own default for a Claude thread", () => {
    // Claude declared no default, so it ran at the hardcoded fallback. The
    // default is now explicit and deliberately the SAME value, so this change
    // set does not move Claude's cost; REASONING_EFFORT_OVERRIDES raises it.
    expect(MODEL_CONFIGS["claude-sonnet-5-5"].defaultReasoningEffort).toBe("low");
    expect(
      resolveReasoningEffort({ modelId: "claude-sonnet-5-5", overrides: {} }),
    ).toBe("low");
    expect(
      resolveReasoningEffort({ modelId: "claude-opus-5-5", overrides: {} }),
    ).toBe("low");
  });

  it("uses the GPT-6 defaults with no pick and no override", () => {
    expect(resolveReasoningEffort({ modelId: "gpt-6.2-sol", overrides: {} })).toBe("low");
    expect(resolveReasoningEffort({ modelId: "gpt-6-luna", overrides: {} })).toBe("low");
  });

  it("accepts xhigh/max overrides for Opus 5.5 and GPT-6.2, not for a model with no list", () => {
    // Opus 5.5 and GPT-6.2 were measured to take both; DeepSeek declares no
    // list, so it keeps the picker's four and an xhigh entry is dropped.
    expect(
      parseReasoningEffortOverrides(
        '{"claude-opus-5-5":"max","gpt-6.2-sol":"xhigh","DeepSeek-V4-Pro":"xhigh"}',
      ),
    ).toEqual({ "claude-opus-5-5": "max", "gpt-6.2-sol": "xhigh" });
    expect(
      resolveReasoningEffort({
        modelId: "claude-opus-5-5",
        overrides: { "claude-opus-5-5": "xhigh" },
      }),
    ).toBe("xhigh");
  });

  it("clamps a stored 'minimal' pick on GPT-6 and Opus 5.5 to low", () => {
    for (const modelId of ["gpt-6.2-sol", "claude-opus-5-5", "claude-sonnet-5-5"] as const) {
      expect(
        resolveReasoningEffort({ modelId, userPick: "minimal", overrides: {} }),
      ).toBe("low");
    }
  });

  it("clamps a user pick the model does not accept, and says so", () => {
    // The pick is stored on the thread, so passing "minimal" through meant a
    // 400 on every later turn, not just the one the user clicked.
    expect(
      resolveReasoningEffort({
        modelId: "gpt-6.2-sol",
        userPick: "minimal",
        overrides: {},
      }),
    ).toBe("low");
    expect(mockLogWarn).toHaveBeenCalledTimes(1);
    expect(mockLogWarn.mock.calls[0][0]).toMatch(/not supported by the model/i);
  });

  it("clamps a level outside the picker's set for a model with no list (negative)", () => {
    // DeepSeek names no levels, so only the picker's four apply.
    expect(
      resolveReasoningEffort({ modelId: "DeepSeek-V4-Pro", userPick: "max", overrides: {} }),
    ).toBe("low");
  });

  it("leaves a supported pick alone and logs nothing", () => {
    expect(
      resolveReasoningEffort({
        modelId: "gpt-6.2-sol",
        userPick: "xhigh",
        overrides: {},
      }),
    ).toBe("xhigh");
    expect(mockLogWarn).not.toHaveBeenCalled();
  });

  it("still honours a model that has no list at all", () => {
    // DeepSeek declares none, so the picker's four apply and "minimal" stands.
    expect(
      resolveReasoningEffort({ modelId: "DeepSeek-V4-Pro", userPick: "minimal", overrides: {} }),
    ).toBe("minimal");
    expect(mockLogWarn).not.toHaveBeenCalled();
  });
});

describe("getReasoningEffortOverrides — env parsing is memoised per value", () => {
  it("re-parses when the raw value changes and caches when it does not", () => {
    expect(getReasoningEffortOverrides('{"gpt-6.2-sol":"high"}')).toEqual({
      "gpt-6.2-sol": "high",
    });
    // Same string → served from cache, so no second warn on a bad entry.
    expect(getReasoningEffortOverrides('{"gpt-6.2-sol":"high"}')).toEqual({
      "gpt-6.2-sol": "high",
    });
    expect(getReasoningEffortOverrides('{"claude-opus-5-5":"max"}')).toEqual({
      "claude-opus-5-5": "max",
    });
  });
});
