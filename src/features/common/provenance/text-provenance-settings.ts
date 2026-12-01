import "server-only";
import type { TextProvenanceSettings } from "./text-provenance-policy";

const OFF_VALUES = new Set(["off", "false", "0", "no"]);

/**
 * Reads the provenance settings from the environment:
 * - TEXT_PROVENANCE_MARKER: "on" (default). "off", "false", "0" or "no"
 *   turn the app marker off.
 * - PROVIDER_TEXT_WATERMARK_MODELS: comma-separated model ids, as in the
 *   model config. The deployments of these models mark text in the model
 *   itself, so their answers get no app marker. Default: empty, which means
 *   every assistant answer gets the app marker.
 */
export function getTextProvenanceSettings(
  env: Record<string, string | undefined> = process.env,
): TextProvenanceSettings {
  const flag = (env.TEXT_PROVENANCE_MARKER ?? "").trim().toLowerCase();
  const providerWatermarkModels = (env.PROVIDER_TEXT_WATERMARK_MODELS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  return {
    enabled: !OFF_VALUES.has(flag),
    providerWatermarkModels: [...new Set(providerWatermarkModels)],
  };
}
