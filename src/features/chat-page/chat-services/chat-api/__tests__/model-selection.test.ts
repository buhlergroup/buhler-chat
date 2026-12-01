import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ── Silence logger noise ──────────────────────────────────────────────────────
vi.mock("@/features/common/services/logger", () => ({
  logDebug: vi.fn(),
  logInfo: vi.fn(),
  logError: vi.fn(),
  logWarn: vi.fn(),
}));

// ── Auth ──────────────────────────────────────────────────────────────────────
vi.mock("@/features/auth-page/helpers", () => ({
  userHashedId: vi.fn(async () => "test-user-hash"),
}));

// ── Usage service ─────────────────────────────────────────────────────────────
const mockCheckLimits = vi.fn(async () => ({ exceeded: false }));
vi.mock("@/features/common/services/usage-service", () => ({
  CheckLimits: (...args: unknown[]) => mockCheckLimits(...args),
}));

// ── Budget service + downgrade config (new cost-control machinery) ─────────────
const mockCheckUserBudget = vi.fn(async () => ({ exceeded: false }) as {
  exceeded: boolean;
  window?: "daily" | "weekly";
  currentUsd?: number;
  limitUsd?: number;
});
vi.mock("@/features/common/services/budget-service", () => ({
  CheckUserBudget: (...args: unknown[]) => mockCheckUserBudget(...args),
}));

const mockGetDowngradeTargets = vi.fn(() => ({
  hardCapSet: [] as string[],
  intentByClass: {} as Record<string, string>,
}));
vi.mock("@/features/common/services/downgrade-config", () => ({
  getDowngradeTargets: (...args: unknown[]) => mockGetDowngradeTargets(...args),
}));

import { resolveModelAndLimits } from "../model-selection";
import { MODEL_CONFIGS, DEFAULT_MODEL } from "../../models";
import type { ChatThreadModel } from "../../models";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeThread(overrides: Partial<ChatThreadModel> = {}): ChatThreadModel {
  return {
    id: "thread-001",
    createdAt: new Date("2026-01-01"),
    isDeleted: false,
    userId: "user-hash",
    name: "Test thread",
    type: "CHAT_THREAD",
    bookmarked: false,
    selectedModel: DEFAULT_MODEL,
    ...overrides,
  } as ChatThreadModel;
}

// Pin deployment names so the test doesn't depend on env vars. PINNED is the
// cheap model (also the cap / fallback target); PREMIUM is an explicit pick
// that is not the default model.
const PINNED_MODEL = "gpt-6-luna" as const;
const PREMIUM = "claude-opus-5-5" as const;
const PINNED_CONFIG = MODEL_CONFIGS[PINNED_MODEL];
const originalDeployment = PINNED_CONFIG.deploymentName;
const originalPremiumDeployment = MODEL_CONFIGS[PREMIUM].deploymentName;

beforeEach(() => {
  (MODEL_CONFIGS[PINNED_MODEL] as any).deploymentName = "pinned-deployment-test";
  (MODEL_CONFIGS[PREMIUM] as any).deploymentName = "premium-deployment-test";
  mockCheckLimits.mockResolvedValue({ exceeded: false });
  mockCheckUserBudget.mockResolvedValue({ exceeded: false });
  mockGetDowngradeTargets.mockReturnValue({ hardCapSet: [], intentByClass: {} });
});

afterEach(() => {
  (MODEL_CONFIGS[PINNED_MODEL] as any).deploymentName = originalDeployment;
  (MODEL_CONFIGS[PREMIUM] as any).deploymentName = originalPremiumDeployment;
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("resolveModelAndLimits — explicit model in payload", () => {
  it("returns the expected modelDeployment and modelConfig for the selected model", async () => {
    const thread = makeThread({ selectedModel: PREMIUM });
    const result = await resolveModelAndLimits({ selectedModel: PINNED_MODEL }, thread);

    expect(result.modelDeployment).toBe("pinned-deployment-test");
    expect(result.modelConfig).toBe(MODEL_CONFIGS[PINNED_MODEL]);
    expect(result.selectedModel).toBe(PINNED_MODEL);
    expect(result.fallbackInfo.fellBack).toBe(false);
  });
});

describe("resolveModelAndLimits — falls back to thread.selectedModel when payload has none", () => {
  it("uses thread.selectedModel when payload.selectedModel is undefined", async () => {
    const thread = makeThread({ selectedModel: PINNED_MODEL });
    const result = await resolveModelAndLimits({}, thread);

    expect(result.selectedModel).toBe(PINNED_MODEL);
    expect(result.modelDeployment).toBe("pinned-deployment-test");
  });
});

describe("resolveModelAndLimits — the fallback model must be deployed", () => {
  // GPT-6 Luna is the configured fallback model, but an environment may not
  // deploy it. Then the turn stays on the model it asked for rather than go
  // to one that cannot answer.
  const LUNAS = ["gpt-6-luna"] as const;
  const savedLuna: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const id of LUNAS) {
      savedLuna[id] = MODEL_CONFIGS[id].deploymentName;
      (MODEL_CONFIGS[id] as any).deploymentName = undefined;
    }
    mockCheckLimits.mockResolvedValue({
      exceeded: true,
      fallbackModel: "gpt-6-luna",
      limitType: "cost",
      currentUsage: 5,
      limit: 1,
    } as any);
  });
  afterEach(() => {
    for (const id of LUNAS) (MODEL_CONFIGS[id] as any).deploymentName = savedLuna[id];
  });

  it("configures GPT-6 Luna as the fallback on every model that has one", () => {
    for (const [id, config] of Object.entries(MODEL_CONFIGS)) {
      if (config.fallbackModel === undefined) continue;
      expect(config.fallbackModel, id).toBe("gpt-6-luna");
    }
  });

  it("uses GPT-6 Luna when it is deployed", async () => {
    (MODEL_CONFIGS["gpt-6-luna"] as any).deploymentName = "gpt6-luna-dep";
    const result = await resolveModelAndLimits(
      { selectedModel: PREMIUM },
      makeThread({ selectedModel: PREMIUM }),
    );
    expect(result.selectedModel).toBe("gpt-6-luna");
    expect(result.modelDeployment).toBe("gpt6-luna-dep");
    expect(result.fallbackInfo.fellBack && result.fallbackInfo.fallbackModel).toBe("gpt-6-luna");
  });

  it("stays on the requested model when no fallback is deployed (negative)", async () => {
    const result = await resolveModelAndLimits(
      { selectedModel: PREMIUM },
      makeThread({ selectedModel: PREMIUM }),
    );
    expect(result.fallbackInfo.fellBack).toBe(false);
    expect(result.selectedModel).toBe(PREMIUM);
  });

  it("never falls back to the model that is over its limit (negative)", async () => {
    // A GPT-6 Luna turn over its own limit must not "fall back" to itself;
    // the chain has nothing else, so the turn stays put.
    (MODEL_CONFIGS["gpt-6-luna"] as any).deploymentName = "gpt6-luna-dep";
    const result = await resolveModelAndLimits(
      { selectedModel: "gpt-6-luna" },
      makeThread({ selectedModel: "gpt-6-luna" }),
    );
    expect(result.fallbackInfo.fellBack).toBe(false);
    expect(result.selectedModel).toBe("gpt-6-luna");
  });
});

describe("resolveModelAndLimits — the selected model must be deployed", () => {
  const TOUCHED = [DEFAULT_MODEL, "gpt-6-luna", "claude-sonnet-5-5"] as const;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const id of TOUCHED) {
      saved[id] = MODEL_CONFIGS[id].deploymentName;
      (MODEL_CONFIGS[id] as any).deploymentName = undefined;
    }
  });
  afterEach(() => {
    for (const id of TOUCHED) (MODEL_CONFIGS[id] as any).deploymentName = saved[id];
  });

  it("uses the server default when the sent model has no deployment", async () => {
    (MODEL_CONFIGS[DEFAULT_MODEL] as any).deploymentName = "default-dep";
    const undeployed = "claude-sonnet-5-5";
    const result = await resolveModelAndLimits(
      { selectedModel: undeployed },
      makeThread({ selectedModel: undefined }),
    );
    expect(result.selectedModel).toBe(DEFAULT_MODEL);
    expect(result.modelDeployment).toBe("default-dep");
  });

  it("uses the deployed fallback chain when the server default has no deployment either", async () => {
    (MODEL_CONFIGS["gpt-6-luna"] as any).deploymentName = "luna-dep";
    const result = await resolveModelAndLimits(
      { selectedModel: DEFAULT_MODEL },
      makeThread({ selectedModel: undefined }),
    );
    expect(result.selectedModel).toBe("gpt-6-luna");
    expect(result.modelDeployment).toBe("luna-dep");
  });

  it("throws when no deployed model is available (negative)", async () => {
    await expect(
      resolveModelAndLimits(
        { selectedModel: DEFAULT_MODEL },
        makeThread({ selectedModel: undefined }),
      ),
    ).rejects.toThrow(`Missing deployment configuration for model ${DEFAULT_MODEL}`);
  });
});

describe("resolveModelAndLimits — limit exceeded triggers fallback", () => {
  it("returns fellBack:true and switches to fallbackModel when limit is exceeded", async () => {
    mockCheckLimits.mockResolvedValue({
      exceeded: true,
      fallbackModel: PINNED_MODEL,
      limitType: "tokens",
      currentUsage: 50_000,
      limit: 40_000,
    });

    const thread = makeThread({ selectedModel: PREMIUM });
    const result = await resolveModelAndLimits({ selectedModel: PREMIUM }, thread);

    expect(result.fallbackInfo.fellBack).toBe(true);
    if (result.fallbackInfo.fellBack) {
      expect(result.fallbackInfo.reason).toBe("perModel");
      expect(result.fallbackInfo.originalModel).toBe(PREMIUM);
      expect(result.fallbackInfo.fallbackModel).toBe(PINNED_MODEL);
      expect(result.fallbackInfo.limitType).toBe("tokens");
    }
    expect(result.selectedModel).toBe(PINNED_MODEL);
    expect(result.modelDeployment).toBe("pinned-deployment-test");
  });
});

describe("resolveModelAndLimits — per-user budget cap (highest precedence)", () => {
  it("downgrades to the cheapest eligible target and OVERRIDES an explicit pick", async () => {
    mockCheckUserBudget.mockResolvedValue({
      exceeded: true,
      window: "daily",
      currentUsd: 4.2,
      limitUsd: 3,
    });
    mockGetDowngradeTargets.mockReturnValue({
      hardCapSet: [PINNED_MODEL],
      intentByClass: {},
    });

    // User explicitly picked gpt-5.5 this turn — cap must still override it.
    const thread = makeThread({ selectedModel: PREMIUM });
    const result = await resolveModelAndLimits({ selectedModel: PREMIUM }, thread);

    expect(result.fallbackInfo.fellBack).toBe(true);
    if (result.fallbackInfo.fellBack) {
      expect(result.fallbackInfo.reason).toBe("cap");
      expect(result.fallbackInfo.originalModel).toBe(PREMIUM);
      expect(result.fallbackInfo.fallbackModel).toBe(PINNED_MODEL);
      expect(result.fallbackInfo.limitType).toBe("cost");
    }
    expect(result.selectedModel).toBe(PINNED_MODEL);
    // Per-model CheckLimits must NOT run once the cap already downgraded.
    expect(mockCheckLimits).not.toHaveBeenCalled();
  });

  it("does NOT downgrade when no eligible target is deployed (fail-safe)", async () => {
    mockCheckUserBudget.mockResolvedValue({ exceeded: true, window: "weekly", currentUsd: 9, limitUsd: 7 });
    mockGetDowngradeTargets.mockReturnValue({ hardCapSet: [], intentByClass: {} });

    const thread = makeThread({ selectedModel: PREMIUM });
    const result = await resolveModelAndLimits({ selectedModel: PREMIUM }, thread);

    expect(result.fallbackInfo.fellBack).toBe(false);
    expect(result.selectedModel).toBe(PREMIUM);
  });

  it("does not 'downgrade' when the cap target equals the current model", async () => {
    mockCheckUserBudget.mockResolvedValue({ exceeded: true, window: "daily", currentUsd: 4, limitUsd: 3 });
    mockGetDowngradeTargets.mockReturnValue({ hardCapSet: [PINNED_MODEL], intentByClass: {} });

    const thread = makeThread({ selectedModel: PINNED_MODEL });
    const result = await resolveModelAndLimits({ selectedModel: PINNED_MODEL }, thread);

    expect(result.fallbackInfo.fellBack).toBe(false);
    expect(result.selectedModel).toBe(PINNED_MODEL);
  });
});

describe("resolveModelAndLimits — intent-based downgrade", () => {
  // The default model needs a deployment here: without one the turn first
  // moves to the deployed fallback (GPT-6 Luna), which hides the downgrade.
  let savedDefault: string | undefined;
  beforeEach(() => {
    savedDefault = (MODEL_CONFIGS[DEFAULT_MODEL] as any).deploymentName;
    (MODEL_CONFIGS[DEFAULT_MODEL] as any).deploymentName = "default-test";
  });
  afterEach(() => {
    (MODEL_CONFIGS[DEFAULT_MODEL] as any).deploymentName = savedDefault;
  });

  it("downgrades by intent when there is NO explicit pick", async () => {
    mockGetDowngradeTargets.mockReturnValue({
      hardCapSet: [],
      intentByClass: { coding: PINNED_MODEL },
    });
    // No payload.selectedModel and thread stays at DEFAULT_MODEL → not explicit.
    const thread = makeThread({ selectedModel: DEFAULT_MODEL, intent: "coding" });
    const result = await resolveModelAndLimits({}, thread);

    expect(result.fallbackInfo.fellBack).toBe(true);
    if (result.fallbackInfo.fellBack) {
      expect(result.fallbackInfo.reason).toBe("intent");
      expect(result.fallbackInfo.fallbackModel).toBe(PINNED_MODEL);
    }
    expect(result.selectedModel).toBe(PINNED_MODEL);
  });

  it("does not 'downgrade' to an intent target that costs more than the model (negative)", async () => {
    const { logWarn } = await import("@/features/common/services/logger");
    vi.mocked(logWarn).mockClear();
    const savedPremium = (MODEL_CONFIGS[PREMIUM] as any).deploymentName;
    (MODEL_CONFIGS[PREMIUM] as any).deploymentName = "premium-test";
    try {
      mockGetDowngradeTargets.mockReturnValue({
        hardCapSet: [],
        intentByClass: { coding: PREMIUM },
      });
      const thread = makeThread({ selectedModel: DEFAULT_MODEL, intent: "coding" });
      const first = await resolveModelAndLimits({}, thread);
      await resolveModelAndLimits({}, thread);
      expect(first.fallbackInfo.fellBack).toBe(false);
      expect(first.selectedModel).toBe(DEFAULT_MODEL);
      const warnings = vi
        .mocked(logWarn)
        .mock.calls.filter(([msg]) => String(msg).includes("costs more"));
      // One warning, although two turns ran.
      expect(warnings).toHaveLength(1);
    } finally {
      (MODEL_CONFIGS[PREMIUM] as any).deploymentName = savedPremium;
    }
  });

  it("RESPECTS an explicit pick (no intent downgrade when payload.selectedModel set)", async () => {
    mockGetDowngradeTargets.mockReturnValue({
      hardCapSet: [],
      intentByClass: { coding: PINNED_MODEL },
    });
    const thread = makeThread({ selectedModel: DEFAULT_MODEL, intent: "coding" });
    const result = await resolveModelAndLimits({ selectedModel: PREMIUM }, thread);

    expect(result.fallbackInfo.fellBack).toBe(false);
    expect(result.selectedModel).toBe(PREMIUM);
  });

  it("cap takes precedence over intent", async () => {
    mockCheckUserBudget.mockResolvedValue({ exceeded: true, window: "daily", currentUsd: 4, limitUsd: 3 });
    mockGetDowngradeTargets.mockReturnValue({
      hardCapSet: [PINNED_MODEL],
      intentByClass: { coding: PREMIUM },
    });
    const thread = makeThread({ selectedModel: DEFAULT_MODEL, intent: "coding" });
    const result = await resolveModelAndLimits({}, thread);

    expect(result.fallbackInfo.fellBack).toBe(true);
    if (result.fallbackInfo.fellBack) {
      expect(result.fallbackInfo.reason).toBe("cap");
    }
    expect(result.selectedModel).toBe(PINNED_MODEL);
  });
});

describe("resolveModelAndLimits — cap downgrade respects vision capability", () => {
  // Cheapest hard-cap target first (DeepSeek, text-only) then a vision-capable
  // one (gpt-6-luna). A text turn should take the cheapest; an image turn must skip
  // the text-only model and take the cheapest VISION-capable target instead —
  // otherwise the image turn would be routed to a model that can't see it.
  const VISIONLESS = "DeepSeek-V4-Pro" as const;
  const VISION_CHEAP = "gpt-6-luna" as const;
  let savedVisionless: string | undefined;
  let savedVision: string | undefined;

  beforeEach(() => {
    savedVisionless = (MODEL_CONFIGS[VISIONLESS] as any).deploymentName;
    savedVision = (MODEL_CONFIGS[VISION_CHEAP] as any).deploymentName;
    (MODEL_CONFIGS[VISIONLESS] as any).deploymentName = "deepseek-test";
    (MODEL_CONFIGS[VISION_CHEAP] as any).deploymentName = "luna-test";
    // Sanity: the fix relies on these real capability flags.
    expect(MODEL_CONFIGS[VISIONLESS].capabilities ?? []).not.toContain("vision");
    expect(MODEL_CONFIGS[VISION_CHEAP].capabilities ?? []).toContain("vision");
    mockCheckUserBudget.mockResolvedValue({ exceeded: true, window: "weekly", currentUsd: 9, limitUsd: 7 });
    mockGetDowngradeTargets.mockReturnValue({
      hardCapSet: [VISIONLESS, VISION_CHEAP],
      intentByClass: {},
    });
  });
  afterEach(() => {
    (MODEL_CONFIGS[VISIONLESS] as any).deploymentName = savedVisionless;
    (MODEL_CONFIGS[VISION_CHEAP] as any).deploymentName = savedVision;
  });

  it("routes a TEXT-only capped turn to the cheapest target (text-only allowed)", async () => {
    const thread = makeThread({ selectedModel: PREMIUM });
    const result = await resolveModelAndLimits({ selectedModel: PREMIUM }, thread);
    expect(result.selectedModel).toBe(VISIONLESS);
  });

  it("routes an IMAGE-bearing capped turn to the cheapest VISION target, NOT the text-only one", async () => {
    const thread = makeThread({ selectedModel: PREMIUM });
    const result = await resolveModelAndLimits(
      { selectedModel: PREMIUM, multimodalImages: ["data:image/png;base64,AAAA"] },
      thread,
    );
    expect(result.selectedModel).toBe(VISION_CHEAP);
    expect(result.selectedModel).not.toBe(VISIONLESS);
  });

  it("does not downgrade an IMAGE-bearing capped turn when no target has vision (Grok has none)", async () => {
    const savedGrok = (MODEL_CONFIGS["grok-4.3"] as any).deploymentName;
    (MODEL_CONFIGS["grok-4.3"] as any).deploymentName = "grok-test";
    mockGetDowngradeTargets.mockReturnValue({
      hardCapSet: [VISIONLESS, "grok-4.3"],
      intentByClass: {},
    });
    try {
      const thread = makeThread({ selectedModel: PREMIUM });
      const result = await resolveModelAndLimits(
        { selectedModel: PREMIUM, multimodalImages: ["data:image/png;base64,AAAA"] },
        thread,
      );
      expect(result.fallbackInfo.fellBack).toBe(false);
      expect(result.selectedModel).toBe(PREMIUM);
    } finally {
      (MODEL_CONFIGS["grok-4.3"] as any).deploymentName = savedGrok;
    }
  });
});

describe("resolveModelAndLimits — intent downgrade respects vision capability", () => {
  let savedTarget: string | undefined;
  let savedDefault: string | undefined;
  beforeEach(() => {
    savedTarget = (MODEL_CONFIGS["DeepSeek-V4-Pro"] as any).deploymentName;
    savedDefault = (MODEL_CONFIGS[DEFAULT_MODEL] as any).deploymentName;
    (MODEL_CONFIGS["DeepSeek-V4-Pro"] as any).deploymentName = "target-test";
    // The image turn stays on the default model, which then needs a deployment.
    (MODEL_CONFIGS[DEFAULT_MODEL] as any).deploymentName = "default-test";
    mockGetDowngradeTargets.mockReturnValue({
      hardCapSet: [],
      intentByClass: { translation: "DeepSeek-V4-Pro" },
    });
  });
  afterEach(() => {
    (MODEL_CONFIGS["DeepSeek-V4-Pro"] as any).deploymentName = savedTarget;
    (MODEL_CONFIGS[DEFAULT_MODEL] as any).deploymentName = savedDefault;
  });

  it("routes a TEXT turn to the intent target without vision", async () => {
    const thread = makeThread({ selectedModel: DEFAULT_MODEL, intent: "translation" });
    const result = await resolveModelAndLimits({}, thread);
    expect(result.selectedModel).toBe("DeepSeek-V4-Pro");
  });

  it("keeps an IMAGE turn on its model when the intent target has no vision", async () => {
    const thread = makeThread({ selectedModel: DEFAULT_MODEL, intent: "translation" });
    const result = await resolveModelAndLimits(
      { multimodalImages: ["data:image/png;base64,AAAA"] },
      thread,
    );
    expect(result.fallbackInfo.fellBack).toBe(false);
    expect(result.selectedModel).toBe(DEFAULT_MODEL);
  });
});

// ---------------------------------------------------------------------------
// Reasoning-effort resolution
// ---------------------------------------------------------------------------

describe("resolveModelAndLimits — reasoning effort", () => {
  it("uses the effective model's default when the user picked nothing", async () => {
    const thread = makeThread({ selectedModel: PINNED_MODEL });
    const result = await resolveModelAndLimits({}, thread);
    expect(result.effectiveReasoningEffort).toBe(
      MODEL_CONFIGS[PINNED_MODEL].defaultReasoningEffort,
    );
  });

  it("lets an explicit user pick win over the model default", async () => {
    const thread = makeThread({ selectedModel: PINNED_MODEL });
    const result = await resolveModelAndLimits(
      { reasoningEffort: "high" },
      thread,
    );
    expect(result.effectiveReasoningEffort).toBe("high");
  });

  it("applies REASONING_EFFORT_OVERRIDES for the model that actually runs", async () => {
    const { resetReasoningEffortOverridesCache } = await import(
      "../../models/reasoning-effort"
    );
    const saved = process.env.REASONING_EFFORT_OVERRIDES;
    process.env.REASONING_EFFORT_OVERRIDES = JSON.stringify({
      [PINNED_MODEL]: "high",
    });
    resetReasoningEffortOverridesCache();
    try {
      const thread = makeThread({ selectedModel: PINNED_MODEL });
      const result = await resolveModelAndLimits({}, thread);
      expect(result.effectiveReasoningEffort).toBe("high");
    } finally {
      if (saved === undefined) delete process.env.REASONING_EFFORT_OVERRIDES;
      else process.env.REASONING_EFFORT_OVERRIDES = saved;
      resetReasoningEffortOverridesCache();
    }
  });

  it("resolves the effort of the DOWNGRADED model, not the one the user asked for", async () => {
    const { resetReasoningEffortOverridesCache } = await import(
      "../../models/reasoning-effort"
    );
    const saved = process.env.REASONING_EFFORT_OVERRIDES;
    // Override only the downgrade TARGET. Resolving the effort before the
    // downgrade (the old order) would miss this entirely.
    process.env.REASONING_EFFORT_OVERRIDES = JSON.stringify({
      [PINNED_MODEL]: "medium",
    });
    resetReasoningEffortOverridesCache();
    // The CheckLimits mock's inferred return type is the narrow
    // `{ exceeded: boolean }`; widen for the exceeded shape.
    mockCheckLimits.mockResolvedValue({
      exceeded: true,
      fallbackModel: PINNED_MODEL,
      limitType: "tokens",
      currentUsage: 50_000,
      limit: 40_000,
    } as unknown as { exceeded: boolean });
    try {
      const thread = makeThread({ selectedModel: PREMIUM });
      const result = await resolveModelAndLimits(
        { selectedModel: PREMIUM },
        thread,
      );
      expect(result.selectedModel).toBe(PINNED_MODEL);
      expect(result.effectiveReasoningEffort).toBe("medium");
    } finally {
      if (saved === undefined) delete process.env.REASONING_EFFORT_OVERRIDES;
      else process.env.REASONING_EFFORT_OVERRIDES = saved;
      resetReasoningEffortOverridesCache();
    }
  });
});

// ---------------------------------------------------------------------------
// Retired model ids (LEGACY_MODEL_ALIASES)
// ---------------------------------------------------------------------------

describe("resolveModelAndLimits — a thread or tab that names a retired model", () => {
  const TOUCHED = ["gpt-6.2-sol", "claude-sonnet-5-5"] as const;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const id of TOUCHED) saved[id] = MODEL_CONFIGS[id].deploymentName;
    (MODEL_CONFIGS["gpt-6.2-sol"] as any).deploymentName = "sol-dep";
    (MODEL_CONFIGS["claude-sonnet-5-5"] as any).deploymentName = "sonnet55-dep";
  });
  afterEach(() => {
    for (const id of TOUCHED) (MODEL_CONFIGS[id] as any).deploymentName = saved[id];
  });

  it("runs a thread stored on gpt-6.1-sol on gpt-6.2-sol", async () => {
    const thread = makeThread({ selectedModel: "gpt-6.1-sol" as never });
    const result = await resolveModelAndLimits({}, thread);
    expect(result.selectedModel).toBe("gpt-6.2-sol");
    expect(result.modelDeployment).toBe("sol-dep");
    expect(result.fallbackInfo.fellBack).toBe(false);
  });

  it("runs a thread stored on a retired Claude model on claude-sonnet-5-5", async () => {
    const thread = makeThread({ selectedModel: "claude-sonnet-5" as never });
    const result = await resolveModelAndLimits({}, thread);
    expect(result.selectedModel).toBe("claude-sonnet-5-5");
    expect(result.modelDeployment).toBe("sonnet55-dep");
  });

  it("maps a retired id sent by a tab loaded before the retirement", async () => {
    const thread = makeThread({ selectedModel: "gpt-6.2-sol" });
    const result = await resolveModelAndLimits(
      { selectedModel: "gpt-5.4-mini" as never },
      thread,
    );
    expect(result.selectedModel).toBe(PINNED_MODEL);
    expect(result.modelDeployment).toBe("pinned-deployment-test");
  });

  it("keeps a stored effort the replacement rejects valid (clamped to low)", async () => {
    // A gpt-5.6 thread could store "none"; GPT-6.2 Sol answers 400 to it.
    const thread = makeThread({
      selectedModel: "gpt-5.6-sol" as never,
      reasoningEffort: "none" as never,
    });
    const result = await resolveModelAndLimits({}, thread);
    expect(result.selectedModel).toBe("gpt-6.2-sol");
    expect(result.effectiveReasoningEffort).toBe("low");
  });
});
