import { describe, expect, it, vi } from "vitest";

const logWarn = vi.hoisted(() => vi.fn());
vi.mock("@/features/common/services/logger", () => ({ logWarn, logInfo: vi.fn(), logError: vi.fn(), logDebug: vi.fn() }));
import { getTextProvenanceSettings } from "./text-provenance-settings";
import { shouldMarkAnswer } from "./text-provenance-policy";

describe("getTextProvenanceSettings", () => {
  it("PROVSET-1: no settings: on, empty model list, every answer marked", () => {
    const s = getTextProvenanceSettings({});
    expect(s).toEqual({ enabled: true, providerWatermarkModels: [] });
    expect(shouldMarkAnswer(s, "assistant", "gpt-6.2-sol")).toBe(true);
    expect(shouldMarkAnswer(s, "assistant", "grok-4.3")).toBe(true);
  });

  it("PROVSET-2: a model in PROVIDER_TEXT_WATERMARK_MODELS gets no app marker", () => {
    const s = getTextProvenanceSettings({ PROVIDER_TEXT_WATERMARK_MODELS: " gpt-6.2-sol , gpt-6-luna,,gpt-6.2-sol " });
    expect(s.providerWatermarkModels).toEqual(["gpt-6.2-sol", "gpt-6-luna"]);
    expect(shouldMarkAnswer(s, "assistant", "gpt-6.2-sol")).toBe(false);
    expect(shouldMarkAnswer(s, "assistant", "gpt-6-luna")).toBe(false);
    expect(shouldMarkAnswer(s, "assistant", "grok-4.3")).toBe(true);
  });

  it("PROVSET-3: a message without a model gets the marker (safe default)", () => {
    const s = getTextProvenanceSettings({ PROVIDER_TEXT_WATERMARK_MODELS: "gpt-6.2-sol" });
    expect(shouldMarkAnswer(s, "assistant", undefined)).toBe(true);
  });

  it.each(["off", "OFF", "false", "0", "no", " off "])("PROVSET-4: TEXT_PROVENANCE_MARKER=%j turns it off", (v) => {
    const s = getTextProvenanceSettings({ TEXT_PROVENANCE_MARKER: v });
    expect(s.enabled).toBe(false);
    expect(shouldMarkAnswer(s, "assistant", "grok-4.3")).toBe(false);
  });

  it.each(["on", "true", "1", ""])("PROVSET-5: TEXT_PROVENANCE_MARKER=%j keeps it on", (v) => {
    expect(getTextProvenanceSettings({ TEXT_PROVENANCE_MARKER: v }).enabled).toBe(true);
  });

  it("PROVSET-6: user messages and absent settings never get the marker", () => {
    const s = getTextProvenanceSettings({});
    expect(shouldMarkAnswer(s, "user", undefined)).toBe(false);
    expect(shouldMarkAnswer(undefined, "assistant", undefined)).toBe(false);
  });

  it("PROVSET-7: an unknown TEXT_PROVENANCE_MARKER value keeps the marker on and logs one warning", () => {
    logWarn.mockClear();
    expect(getTextProvenanceSettings({ TEXT_PROVENANCE_MARKER: "maybe" }).enabled).toBe(true);
    expect(getTextProvenanceSettings({ TEXT_PROVENANCE_MARKER: "maybe" }).enabled).toBe(true);
    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(getTextProvenanceSettings({ TEXT_PROVENANCE_MARKER: "on" }).enabled).toBe(true);
    expect(logWarn).toHaveBeenCalledTimes(1);
  });

  it("PROVSET-8: an app text (sentinel) never gets the marker", () => {
    expect(shouldMarkAnswer(getTextProvenanceSettings({}), "assistant", undefined, true)).toBe(false);
  });
});
