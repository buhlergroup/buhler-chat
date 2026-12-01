"use server";
import "server-only";

import type { AzureOpenAI } from "openai";
import type {
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import type { ReasoningEffort } from "openai/resources/shared";
import { OpenAIMiniInstance } from "@/features/common/services/openai";
import { MODEL_CONFIGS, type ChatIntent } from "../models";

const VALID_INTENTS: ReadonlyArray<ChatIntent> = [
  "coding",
  "translation",
  "summarization",
  "data_analysis",
  "creative",
  "general",
];

/**
 * Parse the `{ "title", "intent" }` JSON the mini model returns. Defensive:
 * tolerates code fences / surrounding prose, clamps the title, validates the
 * intent against the union, and NEVER throws (falls back to safe defaults so
 * the fire-and-forget title call can't break a chat).
 */
function parseTitleAndIntent(raw: string): { title: string; intent: ChatIntent } {
  try {
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) return { title: "", intent: "general" };
    const obj = JSON.parse(match[0]) as { title?: unknown; intent?: unknown };
    const title =
      typeof obj.title === "string"
        ? obj.title.replace(/["':]/g, "").trim().slice(0, 40).trim()
        : "";
    const intent =
      typeof obj.intent === "string" &&
      (VALID_INTENTS as ReadonlyArray<string>).includes(obj.intent)
        ? (obj.intent as ChatIntent)
        : "general";
    return { title, intent };
  } catch {
    return { title: "", intent: "general" };
  }
}

/**
 * The Chat Completions body of the title call. Two fields are wider than the
 * openai SDK types: `prompt_cache_retention` (an Azure OpenAI parameter the
 * SDK does not declare yet) and the GPT-6 effort "none" (the SDK's
 * ReasoningEffort union stops at "minimal").
 */
type CheapTextBody = Omit<ChatCompletionCreateParamsNonStreaming, "reasoning_effort"> & {
  prompt_cache_retention?: "24h";
  reasoning_effort?: ReasoningEffort | "none";
};

/**
 * The body of the cheap background call (thread title and intent). The
 * client (OpenAIMiniInstance) is bound to a deployment on the deployment
 * route, so the model field stays empty: GPT-6 Luna when it is deployed here
 * (openai.production.ts), else AZURE_OPENAI_API_MINI_DEPLOYMENT_NAME. On GPT-6
 * Luna the effort is "none": a title needs no reasoning, and reasoning tokens
 * would count against the 1000-token ceiling. The older mini deployments
 * reject reasoning_effort, so it is sent only to GPT-6 Luna.
 */
function cheapTextBody(messages: ChatCompletionMessageParam[]): CheapTextBody {
  const body: CheapTextBody = {
    model: "",
    max_completion_tokens: 1000,
    stream: false,
    messages,
    // Retain prompt cache entries for 24h (Azure OpenAI).
    prompt_cache_retention: "24h",
  };
  return MODEL_CONFIGS["gpt-6-luna"].deploymentName?.trim()
    ? { ...body, reasoning_effort: "none" }
    : body;
}

/**
 * Sends a CheapTextBody. The SDK-typed parameters carry the fields it knows;
 * the request options carry the whole body, which is what goes on the wire.
 */
async function sendCheapText(client: AzureOpenAI, body: CheapTextBody) {
  const {
    prompt_cache_retention: _retention,
    reasoning_effort: _effort,
    ...params
  } = body;
  return client.chat.completions.create(params, { body });
}

/**
 * Single cheap call that returns BOTH a thread title and a coarse
 * conversation intent for the first user message. Folding intent into the
 * existing title call keeps it free (one request, one model). Fire-and-forget
 * friendly: any failure returns safe defaults rather than throwing.
 */
export const ChatApiTitleAndIntent = async (
  userMessage: string
): Promise<{ title: string; intent: ChatIntent }> => {
  try {
    const shorter = userMessage.slice(0, 300);
    const systemPrompt = `You label the first message of a chat. Respond with ONLY a JSON object of the form {"title": string, "intent": string}.
- title: a short summary or keywords of the user's message, at most 40 characters, no quotes or colons.
- intent: exactly one of "coding", "translation", "summarization", "data_analysis", "creative", "general". Use "general" when unsure.
USERPROMPT: ${shorter}`;

    const body = cheapTextBody([
      { role: "user", content: [{ type: "text", text: systemPrompt }] },
    ]);
    const response = await sendCheapText(OpenAIMiniInstance(), body);

    return parseTitleAndIntent(response.choices[0]?.message?.content ?? "");
  } catch {
    return { title: "", intent: "general" };
  }
};
