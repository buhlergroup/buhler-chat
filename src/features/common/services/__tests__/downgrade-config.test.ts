import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/features/common/services/logger", () => ({
  logWarn: vi.fn(),
}));

import { getBudgetConfig, getDowngradeTargets } from "../downgrade-config";
import { MODEL_CONFIGS } from "@/features/chat-page/chat-services/models";

// Models we toggle deployment names on during tests.
const FOUNDRY = ["DeepSeek-V4-Pro", "Kimi-K3.1-Pro"] as const;
const GPT6_LUNA = "gpt-6-luna" as const;

const savedDeploy: Record<string, string | undefined> = {};
const ENV_KEYS = [
  "DOWNGRADE_DAILY_COST_USD",
  "DOWNGRADE_WEEKLY_COST_USD",
  "DOWNGRADE_HARDCAP_MODELS",
  "DOWNGRADE_INTENT_CODING_MODEL",
  "DOWNGRADE_INTENT_DEFAULT_MODEL",
];
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const id of [...FOUNDRY, GPT6_LUNA]) {
    savedDeploy[id] = MODEL_CONFIGS[id].deploymentName;
  }
  // Every model these tests use is "deployed" by default.
  (MODEL_CONFIGS["DeepSeek-V4-Pro"] as any).deploymentName = "DeepSeek-V4-Pro";
  (MODEL_CONFIGS["Kimi-K3.1-Pro"] as any).deploymentName = "Kimi-K3.1-Pro";
  (MODEL_CONFIGS[GPT6_LUNA] as any).deploymentName = "luna-deploy";
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(() => {
  for (const id of [...FOUNDRY, GPT6_LUNA]) {
    (MODEL_CONFIGS[id] as any).deploymentName = savedDeploy[id];
  }
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe("getBudgetConfig", () => {
  it("parses positive numbers", () => {
    process.env.DOWNGRADE_DAILY_COST_USD = "3";
    process.env.DOWNGRADE_WEEKLY_COST_USD = "7.5";
    expect(getBudgetConfig()).toEqual({ dailyUsd: 3, weeklyUsd: 7.5 });
  });

  it("treats unset / non-numeric / non-positive as 0 (disabled)", () => {
    expect(getBudgetConfig()).toEqual({ dailyUsd: 0, weeklyUsd: 0 });
    process.env.DOWNGRADE_DAILY_COST_USD = "abc";
    process.env.DOWNGRADE_WEEKLY_COST_USD = "-5";
    expect(getBudgetConfig()).toEqual({ dailyUsd: 0, weeklyUsd: 0 });
  });
});

describe("getDowngradeTargets — hardCapSet", () => {
  it("includes flagged+deployed models, sorted cheapest-first by output then input price", () => {
    // Output prices: gpt-6-luna 0.50 < DeepSeek 1.20. Kimi K3.1 Pro is not
    // hardCapEligible (11.50 output, above the default model's).
    const { hardCapSet } = getDowngradeTargets();
    expect(hardCapSet).toEqual(["gpt-6-luna", "DeepSeek-V4-Pro"]);
  });

  it("orders ties by price, not by MODEL_CONFIGS declaration order", () => {
    // Regression guard: with output-price-only sorting this set depended on
    // the order of the MODEL_CONFIGS object literal.
    const { hardCapSet } = getDowngradeTargets();
    const priced = hardCapSet.map((id) => [
      MODEL_CONFIGS[id].pricing.outputPerMillion,
      MODEL_CONFIGS[id].pricing.inputPerMillion,
    ]);
    for (let i = 1; i < priced.length; i++) {
      const [prevOut, prevIn] = priced[i - 1];
      const [out, input] = priced[i];
      expect(prevOut < out || (prevOut === out && prevIn <= input)).toBe(true);
    }
  });

  it("excludes eligible models that are not deployed", () => {
    (MODEL_CONFIGS["DeepSeek-V4-Pro"] as any).deploymentName = undefined;
    const { hardCapSet } = getDowngradeTargets();
    expect(hardCapSet).toEqual(["gpt-6-luna"]);
  });

  it("env allow-list constrains AND reorders the set", () => {
    process.env.DOWNGRADE_HARDCAP_MODELS = "DeepSeek-V4-Pro,gpt-6-luna";
    const { hardCapSet } = getDowngradeTargets();
    expect(hardCapSet).toEqual(["DeepSeek-V4-Pro", "gpt-6-luna"]);
  });

  it("puts a deployed GPT-6 Luna first: it is the cheapest eligible model", () => {
    expect(MODEL_CONFIGS[GPT6_LUNA].hardCapEligible).toBe(true);
    const { hardCapSet } = getDowngradeTargets();
    expect(hardCapSet[0]).toBe("gpt-6-luna");
  });

  it("leaves an undeployed GPT-6 Luna out of the set (negative)", () => {
    (MODEL_CONFIGS[GPT6_LUNA] as any).deploymentName = undefined;
    const { hardCapSet } = getDowngradeTargets();
    expect(hardCapSet).not.toContain("gpt-6-luna");
  });

  it("drops unknown / ineligible ids from the allow-list", () => {
    // Kimi K3.1 Pro is a real, deployed model but NOT hardCapEligible.
    process.env.DOWNGRADE_HARDCAP_MODELS = "nope-model,Kimi-K3.1-Pro,DeepSeek-V4-Pro";
    const { hardCapSet } = getDowngradeTargets();
    expect(hardCapSet).toEqual(["DeepSeek-V4-Pro"]);
  });

  it("maps a retired id in the allow-list to its replacement", () => {
    // gpt-5.6-luna and gpt-5.4-mini are retired; both map to gpt-6-luna,
    // which is listed once.
    process.env.DOWNGRADE_HARDCAP_MODELS = "gpt-5.6-luna,gpt-5.4-mini,DeepSeek-V4-Pro";
    const { hardCapSet } = getDowngradeTargets();
    expect(hardCapSet).toEqual(["gpt-6-luna", "DeepSeek-V4-Pro"]);
  });

  it("drops a retired id whose replacement is not deployed (negative)", () => {
    (MODEL_CONFIGS[GPT6_LUNA] as any).deploymentName = undefined;
    process.env.DOWNGRADE_HARDCAP_MODELS = "gpt-5.6-luna";
    const { hardCapSet } = getDowngradeTargets();
    expect(hardCapSet).toEqual([]);
  });
});

describe("getDowngradeTargets — intentByClass", () => {
  it("maps coding to its configured target", () => {
    process.env.DOWNGRADE_INTENT_CODING_MODEL = "DeepSeek-V4-Pro";
    const { intentByClass } = getDowngradeTargets();
    expect(intentByClass.coding).toBe("DeepSeek-V4-Pro");
    expect(intentByClass.general).toBeUndefined();
    expect(intentByClass.creative).toBeUndefined();
  });

  it("applies the default target to the cheap-friendly classes only", () => {
    process.env.DOWNGRADE_INTENT_DEFAULT_MODEL = "Kimi-K3.1-Pro";
    const { intentByClass } = getDowngradeTargets();
    expect(intentByClass.translation).toBe("Kimi-K3.1-Pro");
    expect(intentByClass.summarization).toBe("Kimi-K3.1-Pro");
    expect(intentByClass.data_analysis).toBe("Kimi-K3.1-Pro");
    expect(intentByClass.creative).toBeUndefined();
    expect(intentByClass.general).toBeUndefined();
  });

  it("drops a retired intent target id with one warning, not mapped (negative)", async () => {
    const { logWarn } = await import("@/features/common/services/logger");
    vi.mocked(logWarn).mockClear();
    process.env.DOWNGRADE_INTENT_CODING_MODEL = "gpt-5.6-luna";
    process.env.DOWNGRADE_INTENT_DEFAULT_MODEL = "Kimi-K2.6";
    const first = getDowngradeTargets().intentByClass;
    const second = getDowngradeTargets().intentByClass;
    expect(first.coding).toBeUndefined();
    expect(first.translation).toBeUndefined();
    expect(second.coding).toBeUndefined();
    const retiredWarnings = vi
      .mocked(logWarn)
      .mock.calls.filter(([msg]) => String(msg).includes("retired model id"));
    // One per setting, although getDowngradeTargets ran twice.
    expect(retiredWarnings).toHaveLength(2);
  });

  it("drops an unknown intent target id", () => {
    process.env.DOWNGRADE_INTENT_CODING_MODEL = "does-not-exist";
    const { intentByClass } = getDowngradeTargets();
    expect(intentByClass.coding).toBeUndefined();
  });

  it("drops an undeployed intent target id", () => {
    (MODEL_CONFIGS["DeepSeek-V4-Pro"] as any).deploymentName = undefined;
    process.env.DOWNGRADE_INTENT_CODING_MODEL = "DeepSeek-V4-Pro";
    const { intentByClass } = getDowngradeTargets();
    expect(intentByClass.coding).toBeUndefined();
  });
});
