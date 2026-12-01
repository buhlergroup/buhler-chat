/**
 * Agent runtime switch for /api/chat. `AGENT_RUNTIME=copilot` runs the turn on
 * the Copilot runtime (copilot-runtime/); anything else, or nothing, keeps the
 * AI SDK loop.
 */
export type AgentRuntime = "ai-sdk" | "copilot";

export function getAgentRuntime(env: Record<string, string | undefined> = process.env): AgentRuntime {
  return env.AGENT_RUNTIME?.trim().toLowerCase() === "copilot" ? "copilot" : "ai-sdk";
}

/** Provider of a model on the Copilot path, or undefined when the path cannot serve it. */
export function copilotProviderFor(config: {
  provider?: string;
  supportsResponsesAPI: boolean;
  deploymentName?: string;
}): "azure" | "anthropic" | "foundry" | undefined {
  if (!config.deploymentName) return undefined;
  const provider = config.provider ?? "azure";
  if (provider === "azure" && config.supportsResponsesAPI) return "azure";
  if (provider === "anthropic") return "anthropic";
  // Foundry models: OpenAI-compatible Chat Completions (providers.ts).
  if (provider === "foundry") return "foundry";
  return undefined;
}

/**
 * Whether the Copilot path can serve this model in this environment: the
 * model maps to a provider AND that provider's endpoint is configured (the
 * same settings providers.ts builds the BYOK providers from).
 */
export function copilotServesModel(
  config: Parameters<typeof copilotProviderFor>[0],
  env: Record<string, string | undefined> = process.env,
): boolean {
  switch (copilotProviderFor(config)) {
    case "azure":
      return !!env.AZURE_OPENAI_API_INSTANCE_NAME?.trim();
    case "anthropic":
      return !!(env.AZURE_ANTHROPIC_RESOURCE_NAME ?? env.AZURE_OPENAI_API_INSTANCE_NAME)?.trim();
    case "foundry":
      return !!env.FOUNDRY_OPENAI_BASE_URL?.trim() && !!env.FOUNDRY_API_KEY;
    default:
      return false;
  }
}
