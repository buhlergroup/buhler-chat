import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";

vi.mock("@/features/common/services/logger", () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }));
vi.mock("@/features/persona-page/persona-services/persona-access", () => ({
  canOpenPersona: vi.fn(),
  currentPersonaViewer: vi.fn(),
  findPersonaDocument: vi.fn(),
}));
vi.mock("@/features/persona-page/persona-services/skills/persona-skill-store", () => ({ loadUsableSkills: vi.fn() }));
vi.mock("@/features/persona-page/persona-services/skills/skill-models", () => ({ buildSkillCatalogPrompt: vi.fn(() => "") }));
vi.mock("@/features/extensions-page/extension-services/extension-runtime", () => ({ resolveExtensionsForChat: vi.fn() }));

import { generalSubAgentModel, selectionIdIfDeployed } from "./subagent-resolver";
import { MODEL_CONFIGS } from "../models";

/** Selection ids of the models deployed in a test environment. */
const deployed = (...ids: string[]) => (id: string) => (ids.includes(id) ? `openai/${id}` : undefined);

describe("generalSubAgentModel", () => {
  it("defaults to GPT-6 Luna, the only entry of the fallback chain", () => {
    expect(generalSubAgentModel({}, deployed("gpt-6-luna", "gpt-6.2-sol"))).toBe("openai/gpt-6-luna");
  });

  it("COPILOT_SUBAGENT_MODEL wins when it is deployed", () => {
    expect(generalSubAgentModel({ COPILOT_SUBAGENT_MODEL: " gpt-6.2-sol " }, deployed("gpt-6.2-sol", "gpt-6-luna"))).toBe("openai/gpt-6.2-sol");
  });

  it("an undeployed COPILOT_SUBAGENT_MODEL falls back to the chain, then to the parent model (negative)", () => {
    expect(generalSubAgentModel({ COPILOT_SUBAGENT_MODEL: "gpt-6.2-sol" }, deployed("gpt-6-luna"))).toBe("openai/gpt-6-luna");
    expect(generalSubAgentModel({}, deployed())).toBeUndefined();
  });
});

describe("selectionIdIfDeployed — a persona pinned to a retired model", () => {
  const patched = ["gpt-6-luna", "claude-sonnet-5-5"] as const;
  const saved = new Map<string, string | undefined>();

  beforeAll(() => {
    for (const id of patched) {
      saved.set(id, MODEL_CONFIGS[id].deploymentName);
      MODEL_CONFIGS[id].deploymentName = `deploy-${id}`;
    }
  });
  afterAll(() => {
    for (const id of patched) MODEL_CONFIGS[id].deploymentName = saved.get(id);
  });

  it("runs on the replacement of the retired model it names", () => {
    expect(selectionIdIfDeployed("gpt-5.6-luna")).toBe("azure/gpt-6-luna");
    expect(selectionIdIfDeployed("claude-sonnet-5")).toBe("anthropic/claude-sonnet-5-5");
  });

  it("has no selection id when the replacement is not deployed (negative)", () => {
    // gpt-6.2-sol (the replacement of gpt-5.5) has no deployment in the test env.
    expect(selectionIdIfDeployed("gpt-5.5")).toBeUndefined();
  });
});
