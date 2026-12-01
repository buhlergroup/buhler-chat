import { ChatCompletionMessage } from "openai/resources/chat/completions";
import {
  OpenAIV1Instance,
  OpenAIV1ReasoningInstance,
} from "@/features/common/services/openai";
import { logError } from "@/features/common/services/logger";

export const CHAT_DOCUMENT_ATTRIBUTE = "CHAT_DOCUMENT";
export const CHAT_THREAD_ATTRIBUTE = "CHAT_THREAD";
export const MESSAGE_ATTRIBUTE = "CHAT_MESSAGE";
export const CHAT_CITATION_ATTRIBUTE = "CHAT_CITATION";

export type ChatModel =
  | "gpt-6.2-sol"
  | "gpt-6-sol"
  | "gpt-6-luna"
  | "gpt-5.6-sol"
  | "gpt-5.6-terra"
  | "gpt-5.6-luna"
  | "gpt-5.5"
  | "gpt-5.4"
  | "gpt-5.4-mini"
  // Foundry-hosted (OpenAI-compatible) models. Served via the "foundry"
  // provider seam, not Azure Responses. DeepSeek/Kimi double as downgrade
  // targets; Grok is a selectable option.
  | "DeepSeek-V4-Pro"
  | "Kimi-K2.6"
  | "grok-4.3"
  // Anthropic Claude models served via the Azure /anthropic surface
  // (Messages API) through the "anthropic" provider seam.
  | "claude-opus-5-5"
  | "claude-opus-4-8"
  | "claude-sonnet-5";

export interface ModelPricing {
  inputPerMillion: number;
  outputPerMillion: number;
  cachedInputPerMillion: number;
  /** UTC timestamp when these published price values were last verified. */
  priceLastCheckedUtc?: string;
  /**
   * Price per 1M tokens WRITTEN into the prompt cache. GPT-6, GPT-5.6 and
   * Anthropic all bill a cache write at 1.25x the uncached input rate; the earlier GPT
   * generations and the Foundry models don't bill writes separately. Absence
   * therefore means "no write surcharge" and the write tokens are billed at
   * `inputPerMillion` like any other input (see computeTokenCostUsd).
   *
   * Set it on every model whose provider reports cache-write tokens, or the
   * cost is under-stated by 25 % of the write portion while the
   * `cacheWriteTokensUsed` metric still reports the true count.
   */
  cacheWritePerMillion?: number;
}

/**
 * Model generation ("family"). Gates provider features that are generation-
 * specific rather than per-model:
 *   - GPT-6 and GPT-5.6 accept the Responses-API `prompt_cache_options` block
 *     and bill cache writes; earlier generations reject it with HTTP 400.
 *   - the persona prompt-cache-key strategy only applies to the generations
 *     in PERSONA_CACHE_KEY_FAMILIES, whose implicit cache matches partial
 *     prefixes.
 *   - each generation accepts a different set of reasoning-effort levels.
 * Absence means "unclassified"; every feature gated on a family treats an
 * absent family as "not that family", so old entries keep working.
 *
 * A NEW generation gets its own value rather than borrowing an old one, so
 * each gate has to name it on purpose. The gates that read the family:
 *   - PERSONA_CACHE_KEY_FAMILIES (below; read by prompt-cache-key.ts)
 *   - WRITE_BILLING_FAMILIES and the pinned effort sets in models.test.ts
 */
export type ModelFamily =
  | "gpt-6.2"
  | "gpt-6"
  | "gpt-5.6"
  | "gpt-5.5"
  | "gpt-5.4"
  | "foundry"
  | "claude";

/**
 * Generations whose implicit prompt cache is shared by every request that
 * sends the same `prompt_cache_key`, so the persona cache-key strategy
 * (prompt-cache-key.ts) pays off for them. GPT-6 behaves like GPT-5.6 here:
 * measured on the dev deployments 2026-09-23, two requests with one key, the
 * same 5,200-token instructions and DIFFERENT user input: the second read
 * 5,203 tokens from cache and wrote only the 23-token new tail, on both
 * gpt-6-sol and gpt-6-luna. GPT-6.2 uses the same implicit prompt cache
 * (implicit mode, 1.25x writes, 0.1x-or-less reads) and is included with it.
 */
export const PERSONA_CACHE_KEY_FAMILIES: ReadonlySet<ModelFamily> = new Set<ModelFamily>([
  "gpt-6.2",
  "gpt-6",
  "gpt-5.6",
]);

/**
 * The upstream provider that serves this model. Switches the route's
 * provider-seam to a different concrete implementation:
 *
 *   - "azure":     @ai-sdk/azure → OpenAI Responses API (default).
 *   - "anthropic": @ai-sdk/anthropic → Azure /anthropic Messages API.
 *   - "foundry":   @ai-sdk/openai createOpenAI() pointed at the Bühler
 *                  Azure AI Foundry OpenAI-compatible endpoint. Chat
 *                  Completions only — no Responses-API tools/reasoning.
 *
 * Absence is treated as "azure" for backward compatibility with existing
 * MODEL_CONFIGS entries.
 */
export type ModelProvider = "azure" | "anthropic" | "foundry";

/**
 * Capability badges shown next to a model in the picker.
 *   - "vision":    accepts image input
 *   - "imageGen":  can generate images
 *   - "webSearch": can search the web
 *   - "code":      can run code (code interpreter / Python)
 * NOTE: imageGen / webSearch / code are Azure-Responses built-in tools and are
 * only callable by provider "azure" models. Anthropic/Foundry models that
 * route through Chat/Messages APIs can't invoke those built-ins.
 */
export type ModelCapability = "vision" | "imageGen" | "webSearch" | "code";

export interface ModelConfig {
  id: ChatModel;
  name: string;
  description: string;
  getInstance: () => any;
  supportsReasoning: boolean;
  supportedSummarizers?: string[];
  supportsResponsesAPI: boolean;
  supportsImageGeneration?: boolean;
  supportsComputerUse?: boolean;
  /** Optional override of the route's provider seam. Defaults to "azure". */
  provider?: ModelProvider;
  /** Model generation. Absence means "unclassified" — see ModelFamily. */
  family?: ModelFamily;
  /**
   * True when the model accepts the Responses-API `prompt_cache_options`
   * block (`{ mode, ttl }`). GPT-6 and GPT-5.6 do. gpt-5.5 and older answer
   * HTTP 400 "prompt_cache_options is not supported on this model", so this
   * capability is gated per model instead of being sent unconditionally.
   */
  promptCacheOptionsSupported?: boolean;
  deploymentName?: string;
  defaultReasoningEffort?: ReasoningEffort;
  /**
   * Effort levels this model's provider accepts. Only needed where they
   * differ from DEFAULT_REASONING_EFFORT_LEVELS: GPT-5.6 adds "xhigh"/"max",
   * both 5.6 and 5.5 add "none", and NEITHER accepts "minimal". Used to
   * validate the REASONING_EFFORT_OVERRIDES env map — sending a level a model
   * rejects is an HTTP 400 on every turn.
   *
   * This array is the PROVIDER's word, measured against the deployment, and
   * nothing may widen it to suit the UI. Both directions are covered:
   * `getPickableReasoningEfforts` hides a level the model does not take, and
   * `resolveReasoningEffort` maps a stored or hand-sent one down to "low"
   * before the request is built. Verified on the dev deployments:
   *
   *   gpt-5.5      400 Unsupported value: 'minimal' is not supported with the
   *                'gpt-5.5-2026-04-24' model. Supported values are: 'none',
   *                'low', 'medium', 'high', and 'xhigh'.
   *   gpt-5.6-*    same, with 'max' additionally supported.
   *   gpt-6-*      same as gpt-5.6 ('gpt-6-sol-2026-09-22' and
   *                'gpt-6-luna-2026-09-22'; measured 2026-09-23).
   *   gpt-6.2-sol  400 Unsupported value: 'none' is not supported with the
   *                'gpt-6.2-sol-2026-11-17' model. Supported values are: 'low',
   *                'medium', 'high', 'xhigh', and 'max'. ('minimal' gives the
   *                same 400; measured on the dev deployment 2026-11-17.)
   *
   * On an Anthropic model the list also decides whether "xhigh"/"max" reach
   * the wire: the anthropic seam passes them through only when the model
   * names them here, and maps them to "high" otherwise.
   */
  supportedReasoningEfforts?: ReadonlyArray<ProviderReasoningEffort>;
  pricing: ModelPricing;
  contextWindow: number;
  /**
   * Upper bound on the tokens the model may emit for one call, passed to
   * streamText/generateText as `maxOutputTokens`. Not a context limit — a
   * guardrail against one runaway turn billing at the output rate.
   *
   * REASONING TOKENS COUNT AGAINST IT. On the Responses API the ceiling covers
   * reasoning plus the visible answer, and on Anthropic's Messages API
   * `max_tokens` covers thinking plus the answer — so at effort "high" and
   * above a turn can spend most of the budget thinking and then be cut off
   * mid-sentence. The chat path surfaces `finishReason: "length"` rather than
   * letting that pass as a complete answer.
   *
   * The numbers, and why they differ:
   *   32000  GPT-6.2, GPT-6, the 5.6 family and 5.5 — reasoning-heavy, and the models people
   *          bring long-form work to. 16000 was measurably tight at high
   *          effort.
   *   16000  Claude (thinking is adaptive, so the cap is the bill guardrail
   *          rather than the thinking budget) and gpt-5.4.
   *    8000  the small models, which are picked for speed and cost.
   *
   * `MAX_OUTPUT_TOKENS_OVERRIDES` overrides this per model per environment;
   * see models/max-output-tokens.ts. Absent here and unset there means no
   * ceiling is sent and the provider default applies.
   */
  maxOutputTokens?: number;
  fallbackModel?: ChatModel;
  dailyTokenLimit?: number;
  dailyCostLimit?: number;
  /**
   * When true, this model may be used as an automatic hard-cap downgrade
   * target (see downgrade-config.ts / budget-service.ts). The set of
   * eligible models is chosen cheapest-first at cap time.
   */
  hardCapEligible?: boolean;
  /**
   * When true, the model is hidden from the user-facing picker (/api/models)
   * but can still be selected programmatically as a downgrade target.
   */
  hiddenFromPicker?: boolean;
  /** Capability badges rendered in the picker (text is implicit for all). */
  capabilities?: ModelCapability[];
  /**
   * Short qualitative label shown as a badge in the picker, e.g.
   * "Best value", "Deep reasoning", "Fast". One per model, kept concise.
   */
  badge?: string;
  /**
   * Task area this model is recommended for, aligned with the GitHub
   * Copilot model comparison taxonomy:
   *   - "General-purpose coding and writing"
   *   - "Fast help with simple or repetitive tasks"
   *   - "Deep reasoning and debugging"
   *   - "Working with visuals (diagrams, screenshots)"
   *   - "Agentic software development"
   *   - "Long-horizon, autonomous coding and agentic tasks"
   *   - "General-purpose coding and agent tasks"
   *   - "Interactive and agentic coding"
   *   - "Long-running agentic coding and knowledge work"
   * Absent means "unclassified" and the picker omits the task-area row.
   */
  taskArea?: string;
  /**
   * Primary use case / "excels at" description, shown in the picker to
   * help users choose the right model for their task. Concise, factual,
   * and aligned with the model's configured capabilities.
   */
  excelsAt?: string;
  /**
   * URL to authoritative model documentation (vendor model card, system
   * card, or documentation page). Shown as a "Learn more" link in the
   * picker. Absent means no link is rendered.
   */
  detailsUrl?: string;
  /**
   * Ceiling on ESTIMATED history tokens carried into a prompt for threads on
   * this model. Absent means the shared default in history-budget.ts
   * (256,000); `HISTORY_TOKEN_BUDGET` overrides both.
   *
   * Not a context limit — the 5.6 family has ~1M tokens of context. It is a
   * cost limit on the history that is re-sent every turn.
   *
   * NO MODEL SETS THIS TODAY. Every model currently takes the module default
   * (or the `HISTORY_TOKEN_BUDGET` env override), so this field is a seam with
   * a reader and no producer. It is kept, not deleted, because a per-model
   * cut-off is the natural lever once one model's input price justifies a
   * different one — set it here on that model and `resolveHistoryBudget`
   * already honours it. Until then, do not describe it as a configured
   * override: nothing configures it.
   *
   * Whatever is configured here is still BOUNDED at resolution time by
   * `longContextThresholdTokens` (minus a reserve) or, failing that, by 60 % of
   * `contextWindow` — see `resolveHistoryBudget`. So this field can lower the
   * budget for an expensive model but cannot raise it past what the model can
   * afford to be handed.
   */
  historyTokenBudget?: number;
  /**
   * Input-token count above which the provider switches this model to a
   * separate, more expensive billing tier — NOT a context limit and not a
   * failure mode. Azure bills GPT-5.6 input above 272k at a "long context"
   * tier at 2x the normal rate (visible as the `LongCo*` meters); nothing
   * errors, the invoice just doubles for the whole request, cached tokens
   * included.
   *
   * `resolveHistoryBudget` keeps the carried history under
   * `longContextThresholdTokens − HISTORY_LONG_CONTEXT_RESERVE`, so a long
   * thread cannot drift over the cliff on its own — which would otherwise be
   * the most expensive way to cross it, since history is re-sent every turn.
   *
   * Absent means "no tier boundary known", and the guard falls back to a
   * fraction of `contextWindow`.
   */
  longContextThresholdTokens?: number;
}

/**
 * Where a per-model fallback goes when the configured `fallbackModel` has no
 * deployment in this environment, in order. GPT-6 Luna is the fallback model;
 * gpt-5.6-luna serves an environment that does not deploy GPT-6 Luna yet.
 */
export const FALLBACK_MODEL_CHAIN: ReadonlyArray<ChatModel> = [
  "gpt-6-luna",
  "gpt-5.6-luna",
];

export const MODEL_CONFIGS: Record<ChatModel, ModelConfig> = {
  // ── GPT-6.2 family (2026-11-17) ─────────────────────────────────────────
  // Replaces GPT-6.1 Sol (see LEGACY_MODEL_ALIASES for stored references).
  // OpenAI list price per 1M tokens, read 2026-11-17
  // (input / output / cached input / cache write): 2.00 / 10.00 / 0.10 / 2.50,
  // the same as GPT-6.1 Sol. Source:
  // https://developers.openai.com/api/docs/models/gpt-6.2-sol
  // Azure meters for 6.2 are not published yet (Retail Prices API and the
  // Azure OpenAI pricing page, 2026-11-17) — NOT VERIFIED against Azure;
  // re-check with tools/Compare-BuhlerChatModelPricing.ps1.
  // Cache writes are 1.25x input; cache reads are 0.05x input (OpenAI prompt
  // caching guide). Above 272k input tokens the request moves to the
  // long-context tier: 2x input and cache rates, 1.5x output.
  // Context 1,050,000 (922,000 input / 128,000 output), knowledge cutoff
  // 2026-06-01. reasoning.effort takes low, medium, high, xhigh and max
  // (measured on the dev deployment 2026-11-17; 'none'/'minimal' answer 400).
  // From GPT-6.2 on, the API drops reasoning items when the conversation
  // prefix changes mid-thread (OpenAI "Using GPT-6.2" guide).
  "gpt-6.2-sol": {
    id: "gpt-6.2-sol",
    name: "GPT-6.2 Sol",
    description: "GPT‑6.2 Sol is OpenAI's go-to model for everyday work, from coding to powering agents at scale, with careful multi-step reasoning",
    badge: "Deep reasoning",
    taskArea: "Interactive and agentic coding",
    excelsAt: "All-round development tasks that benefit from careful, multistep validation",
    detailsUrl: "https://ai.azure.com/catalog/models/gpt-6.2-sol",
    getInstance: () => OpenAIV1ReasoningInstance(),
    family: "gpt-6.2",
    promptCacheOptionsSupported: true,
    supportsReasoning: true,
    supportsResponsesAPI: true,
    supportsImageGeneration: true,
    deploymentName: process.env.AZURE_OPENAI_API_GPT62_SOL_DEPLOYMENT_NAME,
    defaultReasoningEffort: "low",
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    pricing: { inputPerMillion: 2.00, outputPerMillion: 10.00, cachedInputPerMillion: 0.10, cacheWritePerMillion: 2.50, priceLastCheckedUtc: "2026-11-17T00:00:00Z" },
    contextWindow: 1050000,
    longContextThresholdTokens: 272000,
    maxOutputTokens: 32000,
    fallbackModel: "gpt-6-luna",
    capabilities: ["vision", "imageGen", "webSearch", "code"],
  },
  // ── GPT-6 family (2026-09-22) ───────────────────────────────────────────
  // OpenAI list price, 2026-09-23. Azure meters not published yet
  // (2026-09-23). Verify against the Azure retail API.
  // Source: https://developers.openai.com/api/docs/pricing and the model
  // pages https://developers.openai.com/api/docs/models/gpt-6-sol and
  // https://developers.openai.com/api/docs/models/gpt-6-luna.
  // Per 1M tokens (input / output / cached input / cache write):
  //   Sol  2.00 / 10.00 / 0.20 / 2.50
  //   Luna 0.10 /  0.50 / 0.01 / 0.125
  // Cache writes are 1.25x input and cache reads 0.1x, the same shape as 5.6.
  // Above 272k input tokens the request moves to the long-context tier: 2x
  // input and cache rates, 1.5x output (OpenAI model pages).
  // Measured on the dev deployments 2026-09-23: reasoning.effort takes none,
  // low, medium, high, xhigh and max ('minimal' is HTTP 400);
  // prompt_cache_options { implicit, 30m } is accepted and the usage reports
  // cache_write_tokens.
  "gpt-6-sol": {
    id: "gpt-6-sol",
    name: "GPT-6 Sol",
    description: "GPT‑6 Sol is OpenAI's production-ready frontier model for enterprise agents, coding, complex knowledge work, and multi-step reasoning",
    badge: "Deep reasoning",
    taskArea: "Interactive and agentic coding",
    excelsAt: "All-round development tasks that benefit from careful, multistep validation",
    detailsUrl: "https://ai.azure.com/catalog/models/gpt-6-sol",
    getInstance: () => OpenAIV1ReasoningInstance(),
    family: "gpt-6",
    promptCacheOptionsSupported: true,
    supportsReasoning: true,
    supportsResponsesAPI: true,
    supportsImageGeneration: true,
    deploymentName: process.env.AZURE_OPENAI_API_GPT6_SOL_DEPLOYMENT_NAME,
    defaultReasoningEffort: "low",
    supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
    pricing: { inputPerMillion: 2.00, outputPerMillion: 10.00, cachedInputPerMillion: 0.20, cacheWritePerMillion: 2.50, priceLastCheckedUtc: "2026-09-28T00:00:00Z" },
    contextWindow: 1050000,
    longContextThresholdTokens: 272000,
    maxOutputTokens: 32000,
    fallbackModel: "gpt-6-luna",
    capabilities: ["vision", "imageGen", "webSearch", "code"],
  },
  "gpt-6-luna": {
    id: "gpt-6-luna",
    name: "GPT-6 Luna",
    description: "GPT‑6 Luna is OpenAI’s efficient GPT‑6 reasoning model, designed for high-volume workloads where responsiveness and cost efficiency matter.",
    badge: "Best value",
    taskArea: "Fast help with simple or repetitive tasks",
    excelsAt: "Quick, cost-efficient responses for smaller, faster tasks",
    detailsUrl: "https://ai.azure.com/catalog/models/gpt-6-luna",
    getInstance: () => OpenAIV1Instance(),
    family: "gpt-6",
    promptCacheOptionsSupported: true,
    // Mirrors gpt-5.6-luna. The deployment does reason (measured 2026-09-23:
    // 23 reasoning tokens at the API default "medium", 0 at "none"), and so
    // does gpt-5.6-luna, which is also declared non-reasoning: no effort is
    // sent and the picker shows no effort selector.
    supportsReasoning: false,
    supportsResponsesAPI: true,
    deploymentName: process.env.AZURE_OPENAI_API_GPT6_LUNA_DEPLOYMENT_NAME,
    defaultReasoningEffort: "low",
    supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
    pricing: { inputPerMillion: 0.10, outputPerMillion: 0.50, cachedInputPerMillion: 0.01, cacheWritePerMillion: 0.125, priceLastCheckedUtc: "2026-09-28T00:00:00Z" },
    contextWindow: 1050000,
    longContextThresholdTokens: 272000,
    maxOutputTokens: 32000,
    hardCapEligible: true,
    capabilities: ["vision", "webSearch", "code"],
  },
  // ── GPT-5.6 family (2026-07-09) ─────────────────────────────────────────
  // Official list prices per 1M tokens (input / output / cached input / cache
  // write): Sol 5.00 / 30.00 / 0.50 / 6.25, Terra 2.00 / 12.00 / 0.20 / 2.50,
  // Luna 0.20 / 1.20 / 0.02 / 0.25. Cache reads keep the 90% cached-input
  // discount; cache WRITES are billed at 1.25x the uncached input rate and
  // are modelled via ModelPricing.cacheWritePerMillion.
  // Above 272k input tokens the whole request moves to the "long context" tier
  // at 2x the normal rate (the LongCo* meters), which is what
  // longContextThresholdTokens keeps the carried history clear of.
  "gpt-5.6-sol": {
    id: "gpt-5.6-sol",
    name: "GPT-5.6 Sol",
    description: "GPT‑5.6-sol is OpenAI's most capable frontier model, built to deliver faster, more reliable results for complex professional work.",
    badge: "Deep reasoning",
    taskArea: "Deep reasoning and debugging",
    excelsAt: "Complex reasoning over large codebases and long-running agentic work",
    detailsUrl: "https://ai.azure.com/catalog/models/gpt-5.6-sol",
    getInstance: () => OpenAIV1ReasoningInstance(),
    family: "gpt-5.6",
    promptCacheOptionsSupported: true,
    supportsReasoning: true,
    supportsResponsesAPI: true,
    supportsImageGeneration: true,
    deploymentName: process.env.AZURE_OPENAI_API_GPT56_SOL_DEPLOYMENT_NAME,
    defaultReasoningEffort: "low",
    supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
    pricing: { inputPerMillion: 4.00, outputPerMillion: 20.00, cachedInputPerMillion: 0.40, cacheWritePerMillion: 5.00, priceLastCheckedUtc: "2026-09-28T00:00:00Z" },
    contextWindow: 1050000,
    longContextThresholdTokens: 272000,
    maxOutputTokens: 32000,
    fallbackModel: "gpt-6-luna",
    capabilities: ["vision", "imageGen", "webSearch", "code"],
  },
  "gpt-5.6-terra": {
    id: "gpt-5.6-terra",
    name: "GPT-5.6 Terra",
    description: "Balanced GPT-5.6 model for everyday advanced tasks",
    badge: "Balanced",
    taskArea: "General-purpose coding and agent tasks",
    excelsAt: "Balanced everyday interactive and agentic coding",
    detailsUrl: "https://ai.azure.com/catalog/models/gpt-5.6-terra",
    getInstance: () => OpenAIV1ReasoningInstance(),
    family: "gpt-5.6",
    promptCacheOptionsSupported: true,
    supportsReasoning: true,
    supportsResponsesAPI: true,
    supportsImageGeneration: true,
    deploymentName: process.env.AZURE_OPENAI_API_GPT56_TERRA_DEPLOYMENT_NAME,
    // "medium" is the effort at which Terra earns its keep on everyday work
    // (set when Terra was the default model, 2026-09-07). It stays on medium
    // as the fallback default (CODE_FALLBACK_DEFAULT_MODEL). Sol and Luna
    // stay on "low".
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
    pricing: { inputPerMillion: 2.00, outputPerMillion: 12.00, cachedInputPerMillion: 0.20, cacheWritePerMillion: 2.50, priceLastCheckedUtc: "2026-09-28T00:00:00Z" },
    contextWindow: 1050000,
    longContextThresholdTokens: 272000,
    maxOutputTokens: 32000,
    fallbackModel: "gpt-6-luna",
    capabilities: ["vision", "imageGen", "webSearch", "code"],
  },
  "gpt-5.6-luna": {
    id: "gpt-5.6-luna",
    name: "GPT-5.6 Luna",
    description: "Fast and efficient GPT-5.6 model for everyday tasks",
    badge: "Best value",
    taskArea: "Fast help with simple or repetitive tasks",
    excelsAt: "Quick, cost-efficient responses for smaller, faster coding tasks",
    detailsUrl: "https://ai.azure.com/catalog/models/gpt-5.6-luna",
    getInstance: () => OpenAIV1Instance(),
    family: "gpt-5.6",
    promptCacheOptionsSupported: true,
    supportsReasoning: false,
    supportsResponsesAPI: true,
    deploymentName: process.env.AZURE_OPENAI_API_GPT56_LUNA_DEPLOYMENT_NAME,
    defaultReasoningEffort: "low",
    supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
    pricing: { inputPerMillion: 0.20, outputPerMillion: 1.20, cachedInputPerMillion: 0.02, cacheWritePerMillion: 0.25, priceLastCheckedUtc: "2026-09-28T00:00:00Z" },
    contextWindow: 400000,
    longContextThresholdTokens: 272000,
    maxOutputTokens: 32000,
    hardCapEligible: true,
    capabilities: ["vision", "webSearch", "code"],
  },
  "gpt-5.5": {
    id: "gpt-5.5",
    name: "GPT-5.5",
    description: "GPT‑5.5 is a previous-generation OpenAI reasoning model for complex professional work.",
    badge: "Deep reasoning",
    taskArea: "Deep reasoning and debugging",
    excelsAt: "Multi-step problem solving and architecture-level code analysis",
    detailsUrl: "https://ai.azure.com/catalog/models/gpt-5.5",
    getInstance: () => OpenAIV1ReasoningInstance(),
    family: "gpt-5.5",
    supportsReasoning: true,
    supportsResponsesAPI: true,
    supportsImageGeneration: true,
    deploymentName: process.env.AZURE_OPENAI_API_GPT55_DEPLOYMENT_NAME,
    defaultReasoningEffort: "low",
    supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh"],
    // No cacheWritePerMillion: gpt-5.5 does not bill cache writes separately.
    // Standard Global (ShortCo) list price, not the Batch price.
    pricing: { inputPerMillion: 5.00, outputPerMillion: 30.00, cachedInputPerMillion: 0.50, priceLastCheckedUtc: "2026-09-30T00:00:00Z" },
    contextWindow: 1050000,
    maxOutputTokens: 32000,
    fallbackModel: "gpt-6-luna",
    capabilities: ["vision", "imageGen", "webSearch", "code"],
  },
  "gpt-5.4": {
    id: "gpt-5.4",
    name: "GPT-5.4",
    description: "GPT‑5.4 is an older previous-generation OpenAI reasoning model for multi-step analysis and coding.",
    badge: "Deep reasoning",
    taskArea: "Deep reasoning and debugging",
    excelsAt: "Multi-step problem solving and architecture-level code analysis",
    detailsUrl: "https://ai.azure.com/catalog/models/gpt-5.4",
    getInstance: () => OpenAIV1ReasoningInstance(),
    family: "gpt-5.4",
    supportsReasoning: true,
    supportsResponsesAPI: true,
    supportsImageGeneration: true,
    deploymentName: process.env.AZURE_OPENAI_API_GPT54_DEPLOYMENT_NAME,
    defaultReasoningEffort: "low",
    pricing: { inputPerMillion: 2.50, outputPerMillion: 15.00, cachedInputPerMillion: 0.25, priceLastCheckedUtc: "2026-09-28T00:00:00Z" },
    contextWindow: 1050000,
    maxOutputTokens: 16000,
    fallbackModel: "gpt-6-luna",
    capabilities: ["vision", "imageGen", "webSearch", "code"],
  },
  "gpt-5.4-mini": {
    id: "gpt-5.4-mini",
    name: "GPT-5.4 Mini",
    description: "GPT‑5.4‑mini is a compact, cost‑efficient model designed for reliable performance across high‑volume, everyday AI workloads.",
    badge: "Fast",
    taskArea: "Agentic software development",
    excelsAt: "Codebase exploration and is especially effective when using grep-style tools",
    detailsUrl: "https://ai.azure.com/catalog/models/gpt-5.4-mini",
    getInstance: () => OpenAIV1Instance(),
    family: "gpt-5.4",
    supportsReasoning: false,
    supportsResponsesAPI: true,
    deploymentName: process.env.AZURE_OPENAI_API_GPT54_MINI_DEPLOYMENT_NAME,
    defaultReasoningEffort: "medium",
    pricing: { inputPerMillion: 0.75, outputPerMillion: 4.50, cachedInputPerMillion: 0.075, priceLastCheckedUtc: "2026-09-30T00:00:00Z" },
    contextWindow: 400000,
    maxOutputTokens: 8000,
    capabilities: ["vision", "webSearch", "code"],
  },
  // ── Foundry-hosted low-cost downgrade targets ──────────────────────────
  // Served via the "foundry" provider seam (OpenAI-compatible Chat
  // Completions). Chat-only: no Responses-API tools / reasoning. Hidden from
  // the picker by default (downgrade-only). Pricing below is indicative —
  // confirm against the Bühler Foundry contract before enabling in prod.
  "DeepSeek-V4-Pro": {
    id: "DeepSeek-V4-Pro",
    name: "DeepSeek V4 Pro",
    description: "DeepSeek V4 is an efficient MoE model family with 1M context and near state-of-the-art open-source reasoning performance.",
    badge: "Fast",
    taskArea: "General-purpose coding and writing",
    excelsAt: "Fast, accurate code completions and explanations",
    detailsUrl: "https://ai.azure.com/catalog/models/DeepSeek-V4-Pro",
    getInstance: () => {
      throw new Error(
        "Foundry models run via the provider seam (streamText), not the legacy getInstance path",
      );
    },
    provider: "foundry",
    family: "foundry",
    supportsReasoning: false,
    supportsResponsesAPI: false,
    deploymentName: process.env.FOUNDRY_DEEPSEEK_DEPLOYMENT_NAME,
    pricing: { inputPerMillion: 0.3, outputPerMillion: 1.2, cachedInputPerMillion: 0.03, priceLastCheckedUtc: "2026-09-28T00:00:00Z" },
    contextWindow: 163840,
    maxOutputTokens: 8000,
    hardCapEligible: true,
    capabilities: ["code", "imageGen"],
  },
  "Kimi-K2.6": {
    id: "Kimi-K2.6",
    name: "Kimi K2.6",
    description: "Kimi K2.6 is an open-source, native multimodal agentic model that advances practical capabilities in long-horizon coding, coding-driven design, proactive autonomous execution, and swarm-based task orchestration.",
    badge: "Best value",
    taskArea: "General-purpose coding and agent tasks",
    excelsAt: "Fast, reliable answers to lightweight coding questions",
    detailsUrl: "https://ai.azure.com/catalog/models/Kimi-K2.6",
    getInstance: () => {
      throw new Error(
        "Foundry models run via the provider seam (streamText), not the legacy getInstance path",
      );
    },
    provider: "foundry",
    family: "foundry",
    supportsReasoning: false,
    supportsResponsesAPI: false,
    deploymentName: process.env.FOUNDRY_KIMI_DEPLOYMENT_NAME,
    // Azure Retail Prices, 'Azure Kimi' K2.6 Global meters in swedencentral
    // (per 1K tokens): Thinking Inp glbl 0.00095, Thinking Outp glbl 0.004,
    // cached glbl 0.00016.
    pricing: { inputPerMillion: 0.95, outputPerMillion: 4.00, cachedInputPerMillion: 0.16, priceLastCheckedUtc: "2026-09-30T00:00:00Z" },
    contextWindow: 262144,
    maxOutputTokens: 8000,
    hardCapEligible: true,
    // No "vision": the Foundry deployment rejects image input, although the
    // catalog lists the model as multimodal.
    capabilities: ["imageGen", "code"],
  },
  "grok-4.3": {
    id: "grok-4.3",
    name: "Grok 4.3",
    description: "Grok 4.3 is the latest model from xAI, with advanced reasoning, productivity, and multi-agent capabilities, enabling it to achieve state-of-the-art performance across challenging academic and industry benchmarks.",
    badge: "Balanced",
    taskArea: "General-purpose coding and agent tasks",
    excelsAt: "Complex problem-solving challenges, sophisticated reasoning",
    detailsUrl: "https://ai.azure.com/catalog/models/grok-4.3",
    getInstance: () => {
      throw new Error(
        "Foundry models run via the provider seam (streamText), not the legacy getInstance path",
      );
    },
    provider: "foundry",
    family: "foundry",
    // Foundry emits the reasoning item inconsistently; no effort selector.
    supportsReasoning: false,
    supportsResponsesAPI: false,
    deploymentName: process.env.FOUNDRY_GROK_DEPLOYMENT_NAME,
    // TODO: confirm Grok pricing before relying on cost tracking (placeholder).
    pricing: { inputPerMillion: 3.0, outputPerMillion: 15.0, cachedInputPerMillion: 0.75, priceLastCheckedUtc: "2026-09-28T00:00:00Z" },
    contextWindow: 256000,
    maxOutputTokens: 8000,
  },
  // ── Anthropic Claude (Azure /anthropic Messages API) ───────────────────
  // Premium selectable models — NOT downgrade targets. Served via the
  // "anthropic" provider seam. Prices are the Anthropic list prices
  // (https://platform.claude.com/docs/en/about-claude/pricing, read
  // 2026-09-23); Claude in Microsoft Foundry bills at the same per-token rates.
  "claude-opus-5-5": {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    description: "Claude Opus 5.5 is Anthropic's most capable Opus model and a better collaborator. It handles long-running coding and knowledge work, and reports back clearly on what it did, what it found, and what it needs next.",
    badge: "Agentic",
    taskArea: "Long-running agentic coding and knowledge work",
    excelsAt: "Efficient multistep tasks, error recovery, and collaboration",
    detailsUrl: "https://ai.azure.com/catalog/models/claude-opus-5-5",
    getInstance: () => {
      throw new Error(
        "Anthropic models run via the provider seam (streamText), not the legacy getInstance path",
      );
    },
    provider: "anthropic",
    family: "claude",
    supportsReasoning: true,
    supportsResponsesAPI: false,
    // Same default as the other Claude models; see the note on
    // claude-opus-4-8.
    defaultReasoningEffort: "low",
    // Adaptive thinking with output_config.effort. Measured on the dev
    // deployment 2026-09-23: low, xhigh and max each answered HTTP 200 with a
    // thinking block. Anthropic has no "minimal"/"none"; a stored one clamps
    // to "low".
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    deploymentName: process.env.AZURE_ANTHROPIC_OPUS55_DEPLOYMENT_NAME,
    // 5-minute cache write at 1.25x input. The cache READ is 0.05x input on
    // Opus 5.5 (0.20), not the usual 0.1x.
    pricing: {
      inputPerMillion: 4.0,
      outputPerMillion: 20.0,
      cachedInputPerMillion: 0.2,
      cacheWritePerMillion: 5.0,
      priceLastCheckedUtc: "2026-09-28T00:00:00Z",
    },
    contextWindow: 1000000,
    maxOutputTokens: 16000,
    // See the note on claude-opus-4-8.
    capabilities: ["vision", "webSearch"],
  },
  "claude-opus-4-8": {
    id: "claude-opus-4-8",
    name: "Claude Opus 4.8",
    description: "Claude Opus 4.8 is Anthropic's previous-generation Opus model for coding, agents and enterprise workflows.",
    badge: "Deep reasoning",
    taskArea: "Deep reasoning and debugging",
    excelsAt: "Complex problem-solving challenges, sophisticated reasoning",
    detailsUrl: "https://ai.azure.com/catalog/models/claude-opus-4-8",
    getInstance: () => {
      throw new Error(
        "Anthropic models run via the provider seam (streamText), not the legacy getInstance path",
      );
    },
    provider: "anthropic",
    family: "claude",
    supportsReasoning: true,
    supportsResponsesAPI: false,
    // "low", matching the effort every Claude turn has actually been running
    // at: resolveReasoningEffort's hardcoded fallback. Making the default
    // explicit is the fix; RAISING it is a product and cost decision, taken
    // separately, and REASONING_EFFORT_OVERRIDES is the lever for it.
    defaultReasoningEffort: "low",
    deploymentName: process.env.AZURE_ANTHROPIC_OPUS48_DEPLOYMENT_NAME,
    // Anthropic bills a 5-minute ephemeral cache WRITE at 1.25x base input
    // and a read at 0.1x, same shape as GPT-5.6. The write price has to be
    // here or computeTokenCostUsd leaves those tokens in the uncached bucket
    // at 1.0x — and prompt-builder.ts marks a cache_control breakpoint on
    // every Claude turn, so there are always writes to bill.
    pricing: {
      inputPerMillion: 5.0,
      outputPerMillion: 25.0,
      cachedInputPerMillion: 0.5,
      cacheWritePerMillion: 6.25,
      priceLastCheckedUtc: "2026-09-28T00:00:00Z",
    },
    contextWindow: 1000000,
    maxOutputTokens: 16000,
    // Image input + Claude's native web search/fetch (wired in the anthropic
    // seam). Code execution is deferred (needs the separate Anthropic Files
    // API). Can't call the Azure built-ins (image gen etc.).
    capabilities: ["vision", "webSearch"],
  },
  "claude-sonnet-5": {
    id: "claude-sonnet-5",
    name: "Claude Sonnet 5",
    description: "Claude Sonnet 5 is Anthropic's most capable Sonnet model yet, built for coding, agents, and professional work at scale. It brings near-Opus intelligence to the model teams run every day, with the same balance of capability, cost, and speed teams already rely on Sonnet for.",
    badge: "Balanced",
    taskArea: "General-purpose coding and agent tasks",
    excelsAt: "Complex problem-solving challenges, sophisticated reasoning",
    detailsUrl: "https://ai.azure.com/catalog/models/claude-sonnet-5",
    getInstance: () => {
      throw new Error(
        "Anthropic models run via the provider seam (streamText), not the legacy getInstance path",
      );
    },
    provider: "anthropic",
    family: "claude",
    supportsReasoning: true,
    supportsResponsesAPI: false,
    // See the note on claude-opus-4-8.
    defaultReasoningEffort: "low",
    deploymentName: process.env.AZURE_ANTHROPIC_SONNET5_DEPLOYMENT_NAME,
    // 1.25x base input for a 5-minute ephemeral cache write; see the note on
    // claude-opus-4-8.
    pricing: {
      inputPerMillion: 3.0,
      outputPerMillion: 15.0,
      cachedInputPerMillion: 0.3,
      cacheWritePerMillion: 3.75,
      priceLastCheckedUtc: "2026-09-28T00:00:00Z",
    },
    contextWindow: 1000000,
    maxOutputTokens: 16000,
    // Image input + native web search/fetch (wired in the anthropic seam).
    // Code execution deferred (Anthropic Files API differs).
    capabilities: ["vision", "webSearch"],
  },
};

/**
 * Model ids that were removed from MODEL_CONFIGS but may still be stored on
 * chat threads (`selectedModel`), agents/personas (`selectedModel`) or sent
 * by a browser tab that loaded before the deploy. They are mapped to their
 * replacement at read time — there is no database migration — so an old
 * thread or agent keeps its intent instead of dropping to the default model
 * or failing validation.
 *
 * Only the model id is aliased. Usage rows store their cost at write time
 * (usage-data.ts), so historical "gpt-6.1-sol" usage keeps the price it was
 * billed at without a pricing entry here.
 */
export const LEGACY_MODEL_ALIASES: Readonly<Record<string, ChatModel>> = {
  "gpt-6.1-sol": "gpt-6.2-sol",
};

/**
 * Maps a stored or client-sent model id through LEGACY_MODEL_ALIASES.
 * Every other value — a current id, an unknown id, undefined — is returned
 * unchanged, so callers keep their own validation and defaulting.
 */
export function normalizeChatModelId<T extends string | null | undefined>(
  id: T,
): T | ChatModel {
  if (typeof id !== "string") return id;
  return Object.prototype.hasOwnProperty.call(LEGACY_MODEL_ALIASES, id)
    ? LEGACY_MODEL_ALIASES[id]
    : id;
}

/**
 * A copy of a stored document (thread or persona) whose `selectedModel` has
 * gone through normalizeChatModelId. The same object when nothing changes.
 */
export function withNormalizedSelectedModel<T extends { selectedModel?: string }>(
  doc: T,
): T {
  const normalized = normalizeChatModelId(doc.selectedModel);
  return normalized === doc.selectedModel
    ? doc
    : { ...doc, selectedModel: normalized };
}

/**
 * Id lists of an agent that a thread sent to the client must not hold. Threads
 * created before the chat route resolved the agent on every turn stored
 * copies of the agent's Search file ids and sub-agent ids. Those ids are
 * editor-only fields of the agent (PERSONA_EDITOR_ONLY_FIELDS in
 * persona-access.ts). New rows do not store them. Legacy rows keep them for
 * the server (chat-thread-read.ts); every path that returns a thread to the
 * client removes them.
 */
export const THREAD_AGENT_ID_LIST_FIELDS = [
  "personaDocumentIds",
  "codeInterpreterDocumentIds",
  "subAgentIds",
] as const;

/**
 * The thread without the agent id lists of THREAD_AGENT_ID_LIST_FIELDS. A
 * copy when a list is present, else the same object.
 */
export function withoutAgentIdLists<T extends object>(thread: T): T {
  if (!THREAD_AGENT_ID_LIST_FIELDS.some((field) => field in thread)) {
    return thread;
  }
  const copy = { ...thread } as Record<string, unknown>;
  for (const field of THREAD_AGENT_ID_LIST_FIELDS) delete copy[field];
  return copy as T;
}

/** A model this environment can actually route a turn to. */
export function isDeployedModel(id: ChatModel): boolean {
  return !!MODEL_CONFIGS[id]?.deploymentName?.trim();
}

/**
 * The fallback a turn on `current` may actually move to: `preferred` (the
 * model's configured `fallbackModel`) when it is deployed, else the first
 * deployed entry of FALLBACK_MODEL_CHAIN. Never `current` itself, because
 * "falling back" to the model that is over its limit changes nothing.
 * Undefined when no candidate has a deployment here, and the caller then
 * keeps the turn on `current` (fail safe) rather than route it to a model
 * that would answer "Missing deployment configuration".
 */
export function resolveDeployedFallbackModel(
  preferred: ChatModel | undefined,
  current: ChatModel,
): ChatModel | undefined {
  const candidates = [
    ...(preferred ? [preferred] : []),
    ...FALLBACK_MODEL_CHAIN,
  ];
  return candidates.find((id) => id !== current && isDeployedModel(id));
}

/**
 * Model used when the request, the thread and the picker all say nothing.
 * This is the code default; `DEFAULT_MODEL_ID` overrides it at deploy time.
 *
 * GPT-6.2 Sol since 2026-11-17 (it replaced GPT-6.1 Sol, the default from
 * 2026-10-13, at the same list price). Same list price as GPT-6 Sol
 * (2.00 / 10.00, cache write 2.50) with a cheaper cache read (0.10 against
 * 0.20). GPT-6 Sol was the default from 2026-09-23.
 */
export const CODE_DEFAULT_MODEL: ChatModel = "gpt-6.2-sol";

/**
 * The previous code default, tried first when this environment has no
 * deployment for CODE_DEFAULT_MODEL (e.g. no
 * AZURE_OPENAI_API_GPT62_SOL_DEPLOYMENT_NAME yet), so an environment that has
 * not rolled out GPT-6.2 keeps the GPT-6 Sol default it already had.
 */
export const CODE_PREVIOUS_DEFAULT_MODEL: ChatModel = "gpt-6-sol";

/**
 * Model the default falls back to when this environment has no deployment
 * for CODE_DEFAULT_MODEL nor CODE_PREVIOUS_DEFAULT_MODEL. Without it every
 * unpinned chat would go to a model with no deployment and fail with
 * "Missing deployment configuration" on every turn.
 */
export const CODE_FALLBACK_DEFAULT_MODEL: ChatModel = "gpt-5.6-terra";

/**
 * The code default this environment can serve: CODE_DEFAULT_MODEL when it is
 * deployed, else CODE_PREVIOUS_DEFAULT_MODEL, else CODE_FALLBACK_DEFAULT_MODEL,
 * whichever is deployed first. When none is deployed (a bare environment, the
 * unit-test environment, or the client bundle, which cannot read server env
 * vars) there is no better answer, so CODE_DEFAULT_MODEL is returned unchanged.
 */
export function resolveCodeDefaultModel(): ChatModel {
  if (isDeployedModel(CODE_DEFAULT_MODEL)) return CODE_DEFAULT_MODEL;
  for (const fallback of [CODE_PREVIOUS_DEFAULT_MODEL, CODE_FALLBACK_DEFAULT_MODEL]) {
    if (isDeployedModel(fallback)) {
      logError("Code default model has no deployment in this environment — using the fallback", {
        codeDefault: CODE_DEFAULT_MODEL,
        fallback,
      });
      return fallback;
    }
  }
  return CODE_DEFAULT_MODEL;
}

/**
 * Resolve the default model, letting the deployment override the code
 * default via the `DEFAULT_MODEL_ID` env var. A value that is unknown OR has
 * no deployment behind it is ignored with a logged error rather than crashing
 * the app or — worse — silently routing every chat to a model the environment
 * cannot serve.
 *
 * Both checks matter, and for different reasons. An unknown id is a typo. A
 * KNOWN id with no deployment is the more dangerous mistake: it passes the
 * name check, gets written onto every new thread, and then
 * `resolveModelAndLimits` throws "Missing deployment configuration" on every
 * single turn — a 500 per chat that reads like a chat bug rather than a
 * missing app setting. So a candidate has to be deployed here too, as long as
 * there is a deployed alternative to fall back to.
 *
 * NOTE: this is a server-side env var, so it is NOT inlined into the client
 * bundle; a browser evaluating this module sees CODE_DEFAULT_MODEL. That is
 * harmless because the picker takes its default from /api/models (server) and
 * the route re-resolves the effective model server-side on every turn.
 */
export function resolveDefaultModel(
  raw: string | undefined = process.env.DEFAULT_MODEL_ID,
): ChatModel {
  const candidate = raw?.trim();
  if (!candidate) return resolveCodeDefaultModel();
  if (!Object.prototype.hasOwnProperty.call(MODEL_CONFIGS, candidate)) {
    const fallback = resolveCodeDefaultModel();
    logError("DEFAULT_MODEL_ID is not a known model id — ignoring", {
      value: candidate,
      fallback,
    });
    return fallback;
  }
  if (!isDeployedModel(candidate as ChatModel)) {
    // Falling back is only an improvement if the code default (or its
    // fallback) can actually serve a turn. When neither can — a bare
    // environment — there is nothing better to offer, so honour the
    // configured id and let the loud log be the signal.
    const fallback = resolveCodeDefaultModel();
    if (isDeployedModel(fallback)) {
      logError("DEFAULT_MODEL_ID has no deployment in this environment — ignoring", {
        value: candidate,
        fallback,
      });
      return fallback;
    }
    logError(
      "DEFAULT_MODEL_ID has no deployment, and neither does the code default — honouring it anyway",
      { value: candidate, codeDefault: CODE_DEFAULT_MODEL },
    );
  }
  return candidate as ChatModel;
}

export const DEFAULT_MODEL: ChatModel = resolveDefaultModel();

/**
 * Whether a model accepts image input ("vision" capability). An unknown id
 * counts as the default model, the same way the composer resolves it.
 */
export function modelAcceptsImages(id: string | null | undefined): boolean {
  const config = (id && MODEL_CONFIGS[id as ChatModel]) || MODEL_CONFIGS[DEFAULT_MODEL];
  return config?.capabilities?.includes("vision") ?? false;
}

/** Message shown when the user attaches an image for a model without vision. */
export function imageInputNotSupportedMessage(id: string | null | undefined): string {
  const config = (id && MODEL_CONFIGS[id as ChatModel]) || MODEL_CONFIGS[DEFAULT_MODEL];
  return `${config?.name ?? "This model"} accepts text only. Select a model with image input, or remove the image.`;
}

/** Models the user can't currently select (e.g. over budget), with the reason. */
export type DisabledModels = Partial<Record<ChatModel, { reason: string }>>;

export interface ModelAvailability {
  availableModels: Record<ChatModel, ModelConfig>;
  disabledModels: DisabledModels;
}

interface ModelsApiResult {
  ok: boolean;
  data: any;
}

let modelsApiInFlight: Promise<ModelsApiResult> | null = null;

/**
 * One GET /api/models for all callers that ask at the same time.
 *
 * A chat page mounts several pickers at once (composer and header), and each
 * asked the route on its own. Every request runs a budget check on the server
 * (one Cosmos read and one query), so concurrent calls now share one request.
 * The shared promise is dropped as soon as it settles: a later call (e.g. a
 * refresh after a budget downgrade) fetches fresh data. Browser only; on the
 * server every call fetches on its own.
 */
function fetchModelsApi(): Promise<ModelsApiResult> {
  const load = async (): Promise<ModelsApiResult> => {
    const response = await fetch('/api/models');
    if (!response.ok) return { ok: false, data: undefined };
    return { ok: true, data: await response.json() };
  };
  if (typeof window === 'undefined') return load();
  if (!modelsApiInFlight) {
    modelsApiInFlight = load().finally(() => {
      modelsApiInFlight = null;
    });
  }
  return modelsApiInFlight;
}

/**
 * Fetches both the selectable models and any currently-disabled ones (with a
 * reason, e.g. a budget cap) in a single call. Falls back to all models /
 * nothing-disabled if the API is unreachable.
 */
export async function getModelAvailability(): Promise<ModelAvailability> {
  try {
    const response = await fetchModelsApi();
    if (!response.ok) {
      throw new Error('Failed to fetch model availability');
    }
    const data = response.data;
    return {
      availableModels: data.availableModels,
      disabledModels: data.disabledModels ?? {},
    };
  } catch (error) {
    logError("Error fetching model availability", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { availableModels: MODEL_CONFIGS, disabledModels: {} };
  }
}

/**
 * Fetches available models from the server API
 * This is necessary because environment variables are only accessible on the server side
 */
export async function getAvailableModels(): Promise<Record<ChatModel, ModelConfig>> {
  try {
    const response = await fetchModelsApi();
    if (!response.ok) {
      throw new Error('Failed to fetch available models');
    }
    const data = response.data;
    return data.availableModels;
  } catch (error) {
    logError("Error fetching available models", {
      error: error instanceof Error ? error.message : String(error)
    });
    // Fallback to all models if API fails
    return MODEL_CONFIGS;
  }
}

/**
 * Fetches available model IDs from the server API
 */
export async function getAvailableModelIds(): Promise<ChatModel[]> {
  try {
    const response = await fetchModelsApi();
    if (!response.ok) {
      throw new Error('Failed to fetch available models');
    }
    const data = response.data;
    return data.availableModelIds;
  } catch (error) {
    logError("Error fetching available model IDs", {
      error: error instanceof Error ? error.message : String(error)
    });
    // Fallback to all model IDs if API fails
    return Object.keys(MODEL_CONFIGS) as ChatModel[];
  }
}

/**
 * Fetches the default model from the server API
 */
export async function getDefaultModel(): Promise<ChatModel> {
  try {
    const response = await fetchModelsApi();
    if (!response.ok) {
      throw new Error('Failed to fetch default model');
    }
    const data = response.data;
    return data.defaultModel;
  } catch (error) {
    logError("Error fetching default model", {
      error: error instanceof Error ? error.message : String(error)
    });
    return DEFAULT_MODEL;
  }
}

/**
 * Checks if a specific model is available by fetching from server API
 */
export async function isModelAvailable(modelId: ChatModel): Promise<boolean> {
  try {
    const availableModels = await getAvailableModels();
    return !!availableModels[modelId];
  } catch (error) {
    logError("Error checking model availability", {
      modelId,
      error: error instanceof Error ? error.message : String(error)
    });
    // Fallback to checking if model exists in config
    return !!MODEL_CONFIGS[modelId];
  }
}

export interface ChatMessageModel {
  id: string;
  createdAt: Date;
  isDeleted: boolean;
  threadId: string;
  userId: string;
  content: string;
  role: ChatRole;
  name: string;
  multiModalImage?: string;
  multiModalImages?: string[];
  reasoningContent?: string;
  /**
   * Wall-clock the model spent reasoning this turn, in milliseconds. Measured
   * server-side in the /api/chat onChunk timer and round-tripped via the
   * message-adapter so the UI's "Thought for Ns" label survives a reload.
   */
  reasoningDurationMs?: number;
  /** A context compaction that ran in this turn (Copilot path), for the notice after a reload. */
  compaction?: Record<string, string | number>;
  toolCallHistory?: Array<{ name: string; arguments: string; result?: string; timestamp: Date }>;
  /**
   * Ordered layout of the assistant turn's UIMessage parts, including the
   * step boundaries the AI SDK emitted live. Without it a rehydrated turn is
   * rebuilt as one single step — `[text, tool-call…]` — while the live turn
   * was `[tool-call] / [result] / [text]`, so convertToModelMessages produces
   * a DIFFERENT model-message sequence for the same turn and the next request
   * has no cached prefix to match.
   *
   * Entries: "step-start" | "reasoning" | "text:<charCount>" |
   * "tool:<toolCallId>". Text is stored as lengths because the row's
   * `content` is the loss-free concatenation of the turn's text parts, so the
   * per-step slices can be cut back out of it.
   *
   * Absent on rows written before this existed — those keep the old rebuild.
   */
  stepLayout?: string[];
  /**
   * The model id that wrote an assistant row (ModelConfig.id). The chat page
   * uses it to decide if the answer gets the AI provenance marker. Absent on
   * rows written before this existed: those answers get the marker.
   */
  model?: string;
  /**
   * True on an assistant row that holds a fixed text of the app (a sentinel
   * for an empty or failed turn), not a model answer. It gets no AI
   * provenance marker. Absent on model answers and older rows.
   */
  appMessage?: boolean;
  type: typeof MESSAGE_ATTRIBUTE;
  reasoningState?: any;
  /**
   * Stable identifier for the conversational turn this row belongs to.
   * One turn = one user submission + the assistant message + any tool
   * rows generated during it. Allows:
   *   - atomic-turn persistence detection (partial turns are findable)
   *   - turn-level cost rollup
   * Optional for backward compatibility with rows written before this
   * field existed; absence means "pre-turnId data".
   */
  turnId?: string;
  /**
   * Position of this row inside its turn, strictly increasing in the order
   * the rows were produced (assistant text, then each tool call/result).
   * Cosmos rows of one turn are written in a single batch and routinely share
   * a `createdAt` down to the millisecond, so createdAt alone cannot order
   * them; the history loader orders by createdAt, then sequence, then id.
   *
   * Starts at 1 — 0 is left to the user row, which is written separately by
   * loadThreadContext before the turn runs. Optional for backward
   * compatibility: rows written before this field existed have no sequence
   * and keep sorting by createdAt/id alone.
   */
  sequence?: number;
}

export type ChatRole = "system" | "user" | "assistant" | "function" | "tool" | "reasoning";

export type AttachedFileType = "code-interpreter" | "search-indexed";

/**
 * Who put a code interpreter file on the thread. Set by the server only:
 * "upload" = the thread owner uploaded it (/api/code-interpreter/upload),
 * "agent-document" / "skill" = added at chat start from the agent. Rows
 * written before this field existed have none.
 */
export type AttachedFileSource = "upload" | "agent-document" | "skill";

export interface AttachedFileModel {
  id: string;
  name: string;
  type: AttachedFileType;
  uploadedAt?: Date;
  source?: AttachedFileSource;
  /** SHA-256 of the uploaded bytes (content store); absent on older entries. */
  sha256?: string;
}

export interface ThreadUsage {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCachedTokens: number;
  totalCostUsd: number;
  lastUpdated: string;
  // Most-recent turn's token counts. Persisted so a reloaded thread can show
  // the same "Last input/output" the header showed live, instead of 0.
  // Optional for backward compatibility with rows written before this existed.
  /**
   * TURN TOTAL input tokens of the most recent turn: the sum over every step,
   * which is what was billed. NOT the size of the last prompt — see
   * `lastPromptTokens`.
   */
  lastInputTokens?: number;
  lastOutputTokens?: number;
  lastCachedTokens?: number;
  /**
   * LAST-STEP PROMPT SIZE of the most recent turn: the real `inputTokens` of
   * that turn's final step, i.e. how big the last prompt actually was.
   *
   * Kept apart from `lastInputTokens` because AI SDK 7 rolls step usage up
   * ("When there are multiple steps, the usage is the sum of all step usages")
   * and a tool turn therefore bills several prompts while only ever sending
   * one at a time. This is the field the context row shows and the history
   * budget compares against.
   *
   * Absent on rows written before it existed. Readers fall back to
   * `lastInputTokens`, which is exact for a single-step turn and OVERSTATES a
   * multi-step one by roughly the number of steps.
   */
  lastPromptTokens?: number;
  /**
   * Cache WRITE tokens of the most recent turn. Persisted alongside the reads
   * so the header's cache row survives a reload: without it a reloaded thread
   * showed reads and a "plain" figure that silently included the writes, which
   * are the expensive ones (1.25x uncached input on GPT-5.6 and Claude).
   */
  lastCacheWriteTokens?: number;
}

export interface DefaultTools {
  webSearch?: boolean;
  imageGeneration?: boolean;
  companyContent?: boolean;
  codeInterpreter?: boolean;
}

export interface ChatThreadModel {
  id: string;
  name: string;
  createdAt: Date;
  lastMessageAt: Date;
  userId: string;
  useName: string;
  isDeleted: boolean;
  bookmarked: boolean;
  personaMessage: string;
  personaMessageTitle: string;
  extension: string[];
  type: typeof CHAT_THREAD_ATTRIBUTE;
  selectedModel?: ChatModel;
  reasoningEffort?: ReasoningEffort;
  isTemporary?: boolean;
  codeInterpreterContainerId?: string;
  codeInterpreterFileIdsSignature?: string;
  attachedFiles?: Array<AttachedFileModel>;
  usage?: ThreadUsage;
  defaultTools?: DefaultTools;
  /**
   * Conversation intent, classified once at title-creation time and sticky
   * thereafter. Drives intent-based model downgrade (see model-selection.ts /
   * downgrade-config.ts). Absent on threads created before this field existed.
   */
  intent?: ChatIntent;
  /**
   * Id of the agent (persona) this thread was started from. Absent on
   * default/extension/temporary chats and on threads created before this
   * field existed. Used to attribute per-agent usage statistics, and the
   * chat route loads the agent's current Search files and sub-agents through
   * it on every turn (the thread stores no copy of those id lists, see
   * THREAD_AGENT_ID_LIST_FIELDS).
   */
  personaId?: string;
  /**
   * Names (no ids, no URLs) of the agent's code interpreter files that could
   * not be loaded when the chat started, although SharePoint showed them to
   * the user (too large, upload failed). Set by the server only; the chat
   * route tells the model about them (unavailable-agent-files.ts).
   */
  unavailableAgentFiles?: string[];
  /**
   * Number of the agent's code interpreter files whose stored entry could not
   * be found when the chat started (no name is known). Set by the server
   * only; the chat route tells the model the number.
   */
  notFoundAgentFileCount?: number;
  /**
   * Number of the agent's code interpreter files SharePoint did not show to
   * the user when the chat started (no access, moved, deleted). A number
   * only: the names of files the user may not open are never stored. Set by
   * the server only; the chat route tells the model the number.
   */
  notAvailableAgentFileCount?: number;
}

export interface UserPrompt {
  id: string; // thread id
  message: string;
  // Back-compat: single image
  multimodalImage?: string;
  // Preferred: multiple images
  multimodalImages?: string[];
  selectedModel?: ChatModel;
  reasoningEffort?: ReasoningEffort;
  webSearchEnabled?: boolean;
  imageGenerationEnabled?: boolean;
  companyContentEnabled?: boolean;
  codeInterpreterEnabled?: boolean;
  codeInterpreterFileIds?: string[];
  // ISO 8601 datetime from the user's browser, including the local UTC offset
  // (e.g. "2026-05-29T19:40:00.123+02:00"). Forwarded to the built-in `time`
  // tool so the model can answer questions in the user's local time rather
  // than the server's (typically UTC) clock.
  clientDateTime?: string;
}

export type ReasoningEffort = "minimal" | "low" | "medium" | "high";

/**
 * Effort levels a provider will actually accept. Superset of the four values
 * the picker offers: GPT-6 and GPT-5.6 also take "none" / "xhigh" / "max",
 * GPT-5.5 takes "none" / "xhigh", and Claude Opus 5.5 takes "xhigh" / "max". Kept separate from ReasoningEffort so widening what
 * a deployment may configure does not widen what the UI has to render.
 */
export type ProviderReasoningEffort =
  | ReasoningEffort
  | "none"
  | "xhigh"
  | "max";

/** Levels accepted when a ModelConfig names none — the picker's own set. */
export const DEFAULT_REASONING_EFFORT_LEVELS: ReadonlyArray<ProviderReasoningEffort> =
  ["minimal", "low", "medium", "high"];

/**
 * The levels the effort picker may show for a model, in the picker's own
 * order: its four options, minus anything the model's provider does not
 * accept.
 *
 * Filtering rather than trusting the UI's list is the whole point. The picker
 * offered "minimal" to every reasoning model, but no GPT-5.5 or 5.6
 * deployment accepts it — a user selecting it pinned the value on the thread
 * and every later turn answered 400 until they changed it back. A level the
 * provider rejects must not be selectable.
 *
 * Client-safe: a pure filter over MODEL_CONFIGS with no logging and no
 * server-only import, so the selector component can call it directly.
 */
export function getPickableReasoningEfforts(
  modelId: ChatModel | undefined,
): ReadonlyArray<ReasoningEffort> {
  const supported = modelId
    ? MODEL_CONFIGS[modelId]?.supportedReasoningEfforts
    : undefined;
  if (!supported) return DEFAULT_REASONING_EFFORT_LEVELS as ReadonlyArray<ReasoningEffort>;
  return (DEFAULT_REASONING_EFFORT_LEVELS as ReadonlyArray<ReasoningEffort>).filter(
    (level) => supported.includes(level),
  );
}

/**
 * The level to USE for a model, given one that was asked for. An effort the
 * model does not accept maps to "low" — the cheapest level every reasoning
 * model in the table does accept, and the one the code fell back to anyway
 * before any of this was configurable.
 *
 * Mapping rather than passing it through is a change of position, and the
 * reason is measurement: `resolveReasoningEffort` used to argue that
 * "silently rewriting someone's explicit choice is worse than passing it on".
 * It is not, when passing it on is an HTTP 400 on every turn of the thread.
 */
export function clampReasoningEffort(
  modelId: ChatModel | undefined,
  effort: ProviderReasoningEffort,
): ProviderReasoningEffort {
  const supported = modelId
    ? MODEL_CONFIGS[modelId]?.supportedReasoningEfforts
    : undefined;
  const levels = supported ?? DEFAULT_REASONING_EFFORT_LEVELS;
  return levels.includes(effort) ? effort : "low";
}

/**
 * Coarse conversation-intent classes used for intent-based model downgrade.
 * "general" is the safe catch-all (never downgraded). Classified once at
 * title time; see chat-api-text.ts ChatApiTitleAndIntent + downgrade-config.ts.
 */
export type ChatIntent =
  | "coding"
  | "translation"
  | "summarization"
  | "data_analysis"
  | "creative"
  | "general";

export interface ChatDocumentModel {
  id: string;
  name: string;
  chatThreadId: string;
  userId: string;
  isDeleted: boolean;
  createdAt: Date;
  type: typeof CHAT_DOCUMENT_ATTRIBUTE;
  /** Copilot path (index_document): workspace path of the indexed file. */
  workspacePath?: string;
  /** Copilot path: chunks the file has in AI Search. */
  chunkCount?: number;
  /**
   * SHA-256 of the file content in the content store. Absent on rows written
   * before the content store: they keep working, nothing is deduplicated
   * against them.
   */
  sha256?: string;
}

export interface ToolsInterface {
  name: string;
  description: string;
  parameters: any;
}

export type MenuItemsGroupName = "Bookmarked" | "Past 7 days" | "Previous";

export type MenuItemsGroup = {
  groupName: MenuItemsGroupName;
} & ChatThreadModel;

export type ChatCitationModel = {
  id: string;
  content: any;
  userId: string;
  type: typeof CHAT_CITATION_ATTRIBUTE;
};

export type AzureChatCompletionFunctionCall = {
  type: "functionCall";
  response: ChatCompletionMessage.FunctionCall;
};

export type AzureChatCompletionFunctionCallResult = {
  type: "functionCallResult";
  response: string;
};

export type AzureChatCompletionContent = {
  type: "content";
  response: any; // This will be the streaming snapshot from OpenAI
};

export type AzureChatCompletionFinalContent = {
  type: "finalContent";
  response: string;
};

export type AzureChatCompletionError = {
  type: "error";
  response: string;
};

export type AzureChatCompletionAbort = {
  type: "abort";
  response: string;
};

export type AzureChatCompletionReasoning = {
  type: "reasoning";
  response: string;
};

export interface UsageDataResponse {
  /** TURN TOTAL: summed over every step of the last request. */
  inputTokens: number;
  /** TURN TOTAL: summed over every step of the last request. */
  outputTokens: number;
  /** TURN TOTAL: summed over every step of the last request. */
  cachedTokens: number;
  /**
   * Input tokens the provider WROTE into the prompt cache this turn. Optional
   * because the persisted thread usage a reloaded page seeds from does not
   * track writes; the live path always supplies it.
   */
  cacheWriteTokens?: number;
  totalTokens: number;
  costUsd: number;
  threadTotalCostUsd: number;
  threadTotalTokens: number;
  /**
   * LAST-STEP PROMPT SIZE of the last request — the real size of the last
   * prompt sent, which is what the context row means by "context". Optional so
   * a thread seeded from a row written before it existed still renders; those
   * readers fall back to `inputTokens`, which overstates a multi-step turn.
   */
  lastPromptTokens?: number;
  /**
   * Model calls the last request made. Present on the live path; absent for a
   * thread seeded from persisted usage, because it is not persisted.
   */
  stepCount?: number;
  contextWindowSize: number;
  /** Share of the context window the LAST PROMPT filled. */
  contextUsagePercent: number;
  model: string;
}

export type AzureChatCompletionUsageData = {
  type: "usageData";
  response: UsageDataResponse;
};

export type AzureChatCompletionUsageWarning = {
  type: "usageWarning";
  response: {
    message: string;
    originalModel: string;
    fallbackModel: string;
    limitType: "tokens" | "cost";
    currentUsage: number;
    limit: number;
  };
};

export type AzureChatCompletion =
  | AzureChatCompletionError
  | AzureChatCompletionFunctionCall
  | AzureChatCompletionFunctionCallResult
  | AzureChatCompletionContent
  | AzureChatCompletionFinalContent
  | AzureChatCompletionAbort
  | AzureChatCompletionReasoning
  | AzureChatCompletionUsageData
  | AzureChatCompletionUsageWarning;

// https://learn.microsoft.com/en-us/azure/ai-services/document-intelligence/prebuilt/read?view=doc-intel-4.0.0&tabs=sample-code#input-requirements-v4
export enum SupportedFileExtensionsDocumentIntellicence {
  JPEG = "JPEG",
  JPG = "JPG",
  PNG = "PNG",
  BMP = "BMP",
  TIFF = "TIFF",
  HEIF = "HEIF",
  DOCX = "DOCX",
  XLSX = "XLSX",
  PPTX = "PPTX",
  HTML = "HTML",
  PDF = "PDF",
}

// https://platform.openai.com/docs/guides/images?api-mode=responses#image-input-requirements
export enum SupportedFileExtensionsInputImages{
  JPEG = "JPEG",
  JPG = "JPG",
  PNG = "PNG",
  WEBP = "WEBP"
}

export enum SupportedFileExtensionsTextFiles {
  TXT = "TXT",
  LOG = "LOG",
  CSV = "CSV",
  MD = "MD",
  RTF = "RTF",
  HTML = "HTML",
  HTM = "HTM",
  CSS = "CSS",
  JS = "JS",
  JSON = "JSON",
  XML = "XML",
  YML = "YML",
  YAML = "YAML",
  PHP = "PHP",
  PY = "PY",
  JAVA = "JAVA",
  C = "C",
  H = "H",
  CPP = "CPP",
  HPP = "HPP",
  TS = "TS",
  SQL = "SQL",
  INI = "INI",
  CONF = "CONF",
  ENV = "ENV",
  TEX = "TEX",
  SH = "SH",
  BAT = "BAT",
  PS1 = "PS1",
  GITIGNORE = "GITIGNORE",
  GRADLE = "GRADLE",
  GROOVY = "GROOVY",
  MAKEFILE = "MAKEFILE",
  MK = "MK",
  PLIST = "PLIST",
  TOML = "TOML",
  RC = "RC",
}
