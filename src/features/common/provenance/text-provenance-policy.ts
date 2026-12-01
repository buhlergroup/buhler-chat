/**
 * Which assistant answers get the app's provenance marker. Pure: it runs on
 * the server and in the browser. The server reads the settings (see
 * text-provenance-settings.ts) and sends them to the chat page.
 */

/** The client-visible provenance settings. */
export interface TextProvenanceSettings {
  /** False when TEXT_PROVENANCE_MARKER turns the feature off. */
  enabled: boolean;
  /**
   * Model ids whose deployment marks text in the model itself
   * (PROVIDER_TEXT_WATERMARK_MODELS). Answers of these models get no app
   * marker.
   */
  providerWatermarkModels: string[];
}

/** The feature is on and no model is excluded. */
export const DEFAULT_TEXT_PROVENANCE_SETTINGS: TextProvenanceSettings = {
  enabled: true,
  providerWatermarkModels: [],
};

/**
 * True when an answer gets the app marker:
 * - The message is an assistant message.
 * - The feature is on.
 * - The message is a model answer, not a fixed text of the app.
 * - The model of the message is not in the provider watermark list.
 * A message without a model (an older message) gets the marker.
 */
export function shouldMarkAnswer(
  settings: TextProvenanceSettings | null | undefined,
  role: string,
  modelId: string | undefined,
  appMessage = false,
): boolean {
  if (!settings?.enabled || role !== "assistant" || appMessage) return false;
  if (!modelId) return true;
  return !settings.providerWatermarkModels.includes(modelId);
}
