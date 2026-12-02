import "server-only";

import { z } from "zod";
import { tool } from "ai";
import type { SqlQuerySpec } from "@azure/cosmos";
import { userHashedId } from "@/features/auth-page/helpers";
import { HistoryContainer } from "@/features/common/services/cosmos";
import { logInfo } from "@/features/common/services/logger";
import type { ToolContext } from "./tool-context";
import {
  createPastChatCallBudget,
  MAX_KEYWORDS,
  MAX_LIMIT,
  DEFAULT_LIMIT,
  MIN_KEYWORD_CHARS,
  runPastChatSearch,
  type PastChatCallBudget,
  type PastChatDeps,
  type PastChatSearchArgs,
  type ThreadRow,
} from "./past-chats-search";

/**
 * Fixed text: the tool list is part of the cached prompt prefix, so the
 * description and the schema never change between turns.
 */
export const SEARCH_PAST_CHATS_DESCRIPTION =
  "Find the user's own earlier chats with this app, for example when the user says \"we talked about X before\". " +
  "Keyword match (case-insensitive substring, all keywords must match), not a semantic search. " +
  "Only the user's own chats; the current chat is never searched. " +
  "Flow: 1) search the chat titles with keywords (default). " +
  "2) Then search inside a promising chat (threadId + keywords), or read it (threadId, no keywords). " +
  "3) Only when titles give nothing, search the message contents of all chats (scope \"messages\", at most 3 times per answer). " +
  "If nothing is found, try again with synonyms, the other language (the user writes German and English), a word stem or fewer keywords. " +
  "Give the user the link of a chat you refer to.";

const inputSchema = z.object({
  keywords: z
    .array(z.string())
    .nullable()
    .optional()
    .describe(
      `1 to ${MAX_KEYWORDS} keywords, each at least ${MIN_KEYWORD_CHARS} characters; all must match. ` +
        "Required for title and message search, optional with threadId.",
    ),
  threadId: z
    .string()
    .nullable()
    .optional()
    .describe("Search or read inside this one earlier chat (a threadId from an earlier result)."),
  scope: z
    .enum(["titles", "messages"])
    .nullable()
    .optional()
    .describe('Without threadId: "titles" (default, cheap) or "messages" (all message contents; use only when titles give nothing).'),
  from: z.string().nullable().optional().describe("Only messages/chats on or after this date (ISO 8601, e.g. 2026-03-01)."),
  to: z.string().nullable().optional().describe("Only messages/chats on or before this date (ISO 8601)."),
  limit: z
    .number()
    .nullable()
    .optional()
    .describe(`Maximum results (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).`),
});

/** The Cosmos side: one partition per call, always the session user's. */
export const cosmosPastChatDeps: Omit<PastChatDeps, "currentThreadId"> = {
  userId: userHashedId,
  query: async <T,>(spec: SqlQuerySpec, partitionKey: string) => {
    if (!partitionKey) throw new Error("search_past_chats: query without partition key");
    const response = await HistoryContainer().items.query<T>(spec, { partitionKey }).fetchAll();
    return { resources: response.resources, requestCharge: response.requestCharge ?? 0 };
  },
  readThread: async (id: string, partitionKey: string) => {
    if (!partitionKey) throw new Error("search_past_chats: read without partition key");
    const response = await HistoryContainer().item(id, partitionKey).read<ThreadRow>();
    return { resource: response.resource, requestCharge: response.requestCharge ?? 0 };
  },
  log: (message, data) => logInfo(message, data),
};

/**
 * `search_past_chats`: keyword search over the user's own earlier chats
 * (past-chats-search.ts). One budget per toolset: the toolset is built once
 * per request, so the call caps count per turn.
 */
export function searchPastChatsTool(
  ctx: Pick<ToolContext, "threadId">,
  deps: Omit<PastChatDeps, "currentThreadId"> = cosmosPastChatDeps,
  budget: PastChatCallBudget = createPastChatCallBudget(),
) {
  return tool({
    description: SEARCH_PAST_CHATS_DESCRIPTION,
    inputSchema,
    execute: async (args: PastChatSearchArgs) =>
      runPastChatSearch(args, { ...deps, currentThreadId: ctx.threadId }, budget),
  });
}
