/**
 * The core of `search_past_chats`: a keyword search over the user's OWN
 * earlier chats in the history container. No search index, no embeddings:
 * Cosmos `CONTAINS(..., true)` (case-insensitive substring), AND-joined.
 * The model retries with other words itself.
 *
 * Three levels, picked by the arguments:
 *   1. titles (default): CONTAINS on the chat titles. Cheap: the thread rows
 *      of one partition only.
 *   2. one chat (`threadId`): with keywords, the matching messages of that
 *      chat with an excerpt; without keywords, the messages of that chat
 *      (newest last, capped). `c.threadId = @threadId` keeps it cheap.
 *   3. all messages (`scope: "messages"`): CONTAINS on the content of every
 *      message of the user. The expensive path (a scan of the partition), so
 *      it has its own per-turn cap.
 *
 * Security: the user id comes from the server session only (deps.userId),
 * never from the arguments. Every query and the point read carry it as the
 * partition key, so a query never leaves the user's partition and never
 * fans out. All values go in as query parameters; the query text is fixed.
 *
 * AI provenance markers: excerpts and read-back messages are cleaned with
 * stripProvenanceMarkers before the excerpt window is found. The CONTAINS
 * filter runs on the stored text, which can hold markers a user pasted. A
 * marker sits between words (after one space, at the end of a block), so a
 * single-word keyword still matches; a keyword that spans the end of a
 * marked block does not.
 *
 * This module has no server imports: the Cosmos calls come in through deps.
 */
import type { SqlParameter, SqlQuerySpec } from "@azure/cosmos";
import { stripProvenanceMarkers } from "@/features/common/provenance/text-provenance-marker";
import { ToolUserError } from "./tool-user-error";

/** Row types in the history container (CHAT_THREAD_ATTRIBUTE / MESSAGE_ATTRIBUTE in models.ts). */
export const THREAD_TYPE = "CHAT_THREAD";
export const MESSAGE_TYPE = "CHAT_MESSAGE";

export const MIN_KEYWORD_CHARS = 3;
export const MAX_KEYWORD_CHARS = 100;
export const MAX_KEYWORDS = 5;
export const DEFAULT_LIMIT = 10;
export const MAX_LIMIT = 20;
/** Calls of the tool per turn, all levels. */
export const MAX_CALLS_PER_TURN = 10;
/** Calls with scope "messages" (the partition scan) per turn. */
export const MAX_MESSAGE_SCOPE_CALLS_PER_TURN = 3;
/** Characters of an excerpt. */
export const EXCERPT_CHARS = 300;
/** Reading one chat: at most this many messages ... */
export const READ_MAX_MESSAGES = 40;
/** ... at most this many characters in total ... */
export const READ_MAX_CHARS = 24_000;
/** ... and at most this many characters of one message. */
export const READ_MAX_MESSAGE_CHARS = 4_000;
/**
 * Deleted or temporary chats sent as one array parameter. Above this the
 * query does not exclude them and the result is filtered after the query
 * (correct, but TOP can then return fewer rows than it could).
 */
export const MAX_EXCLUDED_THREADS_IN_QUERY = 2_000;

export const PAST_CHAT_SEARCH_ENV = "SEARCH_PAST_CHATS_ENABLED";
const OFF_VALUES: ReadonlySet<string> = new Set(["false", "0", "off", "no"]);

/** SEARCH_PAST_CHATS_ENABLED: on when unset; "false", "0", "off" or "no" turns it off. */
export function pastChatSearchEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = env[PAST_CHAT_SEARCH_ENV]?.trim().toLowerCase();
  return !v || !OFF_VALUES.has(v);
}

/** The link to a chat in the app (relative, as the chat menu uses it). */
export function chatLink(threadId: string): string {
  return `/chat/${encodeURIComponent(threadId)}`;
}

export interface PastChatSearchArgs {
  keywords?: string[] | null;
  threadId?: string | null;
  scope?: "titles" | "messages" | null;
  from?: string | null;
  to?: string | null;
  limit?: number | null;
}

export type PastChatMode = "titles" | "messages" | "thread-search" | "thread-read";

export interface PastChatQueryPlan {
  mode: PastChatMode;
  keywords: string[];
  threadId?: string;
  /** Inclusive lower bound, ISO 8601 UTC. */
  fromIso?: string;
  /** Exclusive upper bound, ISO 8601 UTC. */
  toIsoExclusive?: string;
  limit: number;
}

const THREAD_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function parseDate(value: string, name: "from" | "to"): Date {
  const d = new Date(value.trim());
  if (Number.isNaN(d.getTime())) {
    throw new ToolUserError(`search_past_chats: "${name}" is not a valid ISO date (use YYYY-MM-DD).`);
  }
  return d;
}

/**
 * Checks the arguments and picks the level. Throws a ToolUserError (shown
 * to the model and the user) for a short keyword, too many keywords, a
 * missing keyword, a bad thread id or a bad date.
 */
export function planPastChatSearch(args: PastChatSearchArgs): PastChatQueryPlan {
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const raw of args.keywords ?? []) {
    if (typeof raw !== "string") continue;
    const k = raw.replace(/\s+/g, " ").trim();
    if (!k) continue;
    const lower = k.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    keywords.push(k);
  }
  if (keywords.length > MAX_KEYWORDS) {
    throw new ToolUserError(
      `search_past_chats: at most ${MAX_KEYWORDS} keywords (all must match). Use fewer, more specific words.`,
    );
  }
  const short = keywords.filter((k) => Array.from(k).length < MIN_KEYWORD_CHARS);
  if (short.length > 0) {
    throw new ToolUserError(
      `search_past_chats: keywords need at least ${MIN_KEYWORD_CHARS} characters (too short: ${short
        .map((k) => `"${k}"`)
        .join(", ")}). Pick more specific words.`,
    );
  }
  const long = keywords.find((k) => Array.from(k).length > MAX_KEYWORD_CHARS);
  if (long) {
    throw new ToolUserError(
      `search_past_chats: a keyword has more than ${MAX_KEYWORD_CHARS} characters. Use single words or short phrases.`,
    );
  }

  const threadId = typeof args.threadId === "string" ? args.threadId.trim() : "";
  if (threadId && !THREAD_ID_PATTERN.test(threadId)) {
    throw new ToolUserError("search_past_chats: threadId is not a valid chat id. Use a threadId from an earlier result.");
  }

  const mode: PastChatMode = threadId
    ? keywords.length > 0
      ? "thread-search"
      : "thread-read"
    : args.scope === "messages"
      ? "messages"
      : "titles";
  if ((mode === "titles" || mode === "messages") && keywords.length === 0) {
    throw new ToolUserError(
      "search_past_chats: give 1 to 5 keywords (or a threadId to read one chat).",
    );
  }

  let fromIso: string | undefined;
  let toIsoExclusive: string | undefined;
  let fromTime: number | undefined;
  if (args.from) {
    const d = parseDate(args.from, "from");
    fromTime = d.getTime();
    fromIso = d.toISOString();
  }
  if (args.to) {
    const d = parseDate(args.to, "to");
    // A date without a time means the whole day.
    const end = DATE_ONLY_PATTERN.test(args.to.trim()) ? d.getTime() + DAY_MS : d.getTime() + 1;
    if (fromTime !== undefined && end <= fromTime) {
      throw new ToolUserError('search_past_chats: "to" is before "from".');
    }
    toIsoExclusive = new Date(end).toISOString();
  }

  const requested = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.floor(args.limit) : DEFAULT_LIMIT;
  const limit = Math.min(MAX_LIMIT, Math.max(1, requested));

  return { mode, keywords, ...(threadId ? { threadId } : {}), fromIso, toIsoExclusive, limit };
}

// ─── query builders ─────────────────────────────────────────────────────────

function keywordClauses(field: string, keywords: string[], params: SqlParameter[]): string {
  return keywords
    .map((k, i) => {
      params.push({ name: `@k${i}`, value: k });
      return ` AND CONTAINS(${field}, @k${i}, true)`;
    })
    .join("");
}

const NOT_TEMPORARY = "(NOT IS_DEFINED(c.isTemporary) OR c.isTemporary = false)";

/** Level 1: chat titles of the user, without the current, deleted and temporary chats. */
export function buildTitleQuery(plan: PastChatQueryPlan, currentThreadId: string): SqlQuerySpec {
  const parameters: SqlParameter[] = [
    { name: "@top", value: plan.limit },
    { name: "@threadType", value: THREAD_TYPE },
    { name: "@currentThreadId", value: currentThreadId },
  ];
  let query =
    "SELECT TOP @top c.id, c.name, c.createdAt, c.lastMessageAt FROM c" +
    ` WHERE c.type = @threadType AND c.isDeleted = false AND ${NOT_TEMPORARY}` +
    " AND c.id != @currentThreadId" +
    keywordClauses("c.name", plan.keywords, parameters);
  if (plan.fromIso) {
    // A chat counts when it had a message in the range.
    query += " AND (c.lastMessageAt >= @from OR c.createdAt >= @from)";
    parameters.push({ name: "@from", value: plan.fromIso });
  }
  if (plan.toIsoExclusive) {
    query += " AND c.createdAt < @to";
    parameters.push({ name: "@to", value: plan.toIsoExclusive });
  }
  query += " ORDER BY c.createdAt DESC";
  return { query, parameters };
}

/** Live user and assistant messages (no system, tool or deleted rows). */
function messageFilter(parameters: SqlParameter[]): string {
  parameters.push(
    { name: "@messageType", value: MESSAGE_TYPE },
    { name: "@roleUser", value: "user" },
    { name: "@roleAssistant", value: "assistant" },
  );
  return (
    " WHERE c.type = @messageType AND c.isDeleted = false" +
    " AND (c.role = @roleUser OR c.role = @roleAssistant)"
  );
}

function dateClauses(plan: PastChatQueryPlan, parameters: SqlParameter[]): string {
  let clause = "";
  if (plan.fromIso) {
    clause += " AND c.createdAt >= @from";
    parameters.push({ name: "@from", value: plan.fromIso });
  }
  if (plan.toIsoExclusive) {
    clause += " AND c.createdAt < @to";
    parameters.push({ name: "@to", value: plan.toIsoExclusive });
  }
  return clause;
}

/**
 * Level 3: message contents of all the user's chats. `excludedThreadIds`
 * (deleted and temporary chats) go in as one array parameter, so TOP counts
 * only rows that can be shown. Messages of a deleted chat are soft-deleted
 * with it; the array covers older or partly deleted chats and temporary ones.
 */
export function buildAllMessagesQuery(
  plan: PastChatQueryPlan,
  currentThreadId: string,
  excludedThreadIds: readonly string[] | undefined,
): SqlQuerySpec {
  const parameters: SqlParameter[] = [{ name: "@top", value: plan.limit }];
  let query =
    "SELECT TOP @top c.id, c.threadId, c.role, c.createdAt, c.content FROM c" +
    messageFilter(parameters) +
    " AND c.threadId != @currentThreadId";
  parameters.push({ name: "@currentThreadId", value: currentThreadId });
  if (excludedThreadIds && excludedThreadIds.length > 0) {
    query += " AND NOT ARRAY_CONTAINS(@excludedThreadIds, c.threadId)";
    parameters.push({ name: "@excludedThreadIds", value: [...excludedThreadIds] });
  }
  query += keywordClauses("c.content", plan.keywords, parameters);
  query += dateClauses(plan, parameters);
  query += " ORDER BY c.createdAt DESC";
  return { query, parameters };
}

/**
 * Level 2: the messages of one chat, with or without keywords. Reading
 * (no keywords) fetches one row more than it shows, to know if older
 * messages exist.
 */
export function buildThreadMessagesQuery(plan: PastChatQueryPlan): SqlQuerySpec {
  if (!plan.threadId) throw new Error("buildThreadMessagesQuery needs a threadId");
  const top = plan.mode === "thread-read" ? READ_MAX_MESSAGES + 1 : plan.limit;
  const parameters: SqlParameter[] = [{ name: "@top", value: top }];
  let query =
    "SELECT TOP @top c.id, c.role, c.createdAt, c.content FROM c" +
    messageFilter(parameters) +
    " AND c.threadId = @threadId";
  parameters.push({ name: "@threadId", value: plan.threadId });
  query += keywordClauses("c.content", plan.keywords, parameters);
  query += dateClauses(plan, parameters);
  query += " ORDER BY c.createdAt DESC";
  return { query, parameters };
}

/** Ids of the user's deleted or temporary chats. Equality filters only: an index lookup. */
export function buildExcludedThreadsQuery(): SqlQuerySpec {
  return {
    query:
      "SELECT VALUE c.id FROM c WHERE c.type = @threadType AND (c.isDeleted = true OR c.isTemporary = true)",
    parameters: [{ name: "@threadType", value: THREAD_TYPE }],
  };
}

/** Title and state of the chats of some message hits. */
export function buildThreadLookupQuery(threadIds: readonly string[]): SqlQuerySpec {
  return {
    query:
      "SELECT c.id, c.name, c.isDeleted, c.isTemporary FROM c" +
      " WHERE c.type = @threadType AND ARRAY_CONTAINS(@threadIds, c.id)",
    parameters: [
      { name: "@threadType", value: THREAD_TYPE },
      { name: "@threadIds", value: [...threadIds] },
    ],
  };
}

// ─── excerpts ───────────────────────────────────────────────────────────────

/**
 * About `size` characters of the message around the first keyword hit,
 * markers removed first and white space folded. Without a hit (for example
 * a keyword that spans a marker in the stored text) the start of the text.
 */
export function makeExcerpt(content: string, keywords: readonly string[], size = EXCERPT_CHARS): string {
  const text = stripProvenanceMarkers(content ?? "").replace(/\s+/g, " ").trim();
  if (text.length <= size) return text;
  const lower = text.toLowerCase();
  let hit = -1;
  for (const k of keywords) {
    const i = lower.indexOf(k.toLowerCase());
    if (i !== -1 && (hit === -1 || i < hit)) hit = i;
  }
  let start = hit <= 0 ? 0 : Math.max(0, hit - Math.floor(size / 3));
  let end = Math.min(text.length, start + size);
  if (end === text.length) start = Math.max(0, end - size);
  // Cut at a word boundary when one is close.
  if (start > 0) {
    const space = text.indexOf(" ", start);
    if (space !== -1 && space - start < 20 && (hit === -1 || space < hit)) start = space + 1;
  }
  if (end < text.length) {
    const space = text.lastIndexOf(" ", end);
    if (space > start && end - space < 20) end = space;
  }
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

// ─── per-turn budget ────────────────────────────────────────────────────────

export interface PastChatCallBudget {
  /** Counts one call; throws a ToolUserError when the turn has used its calls. */
  take(mode: PastChatMode): void;
}

/** One budget per toolset, and the toolset is built once per request (turn). */
export function createPastChatCallBudget(
  maxCalls = MAX_CALLS_PER_TURN,
  maxMessageScopeCalls = MAX_MESSAGE_SCOPE_CALLS_PER_TURN,
): PastChatCallBudget {
  let calls = 0;
  let messageScopeCalls = 0;
  return {
    take(mode) {
      if (calls >= maxCalls) {
        throw new ToolUserError(
          `search_past_chats: limit of ${maxCalls} calls in one answer reached. Answer with what you found, or ask the user for more specific words.`,
        );
      }
      if (mode === "messages" && messageScopeCalls >= maxMessageScopeCalls) {
        throw new ToolUserError(
          `search_past_chats: limit of ${maxMessageScopeCalls} searches with scope "messages" in one answer reached. Search the titles or inside one chat (threadId), or answer with what you found.`,
        );
      }
      calls++;
      if (mode === "messages") messageScopeCalls++;
    },
  };
}

// ─── the search ─────────────────────────────────────────────────────────────

export interface ThreadRow {
  id: string;
  type?: string;
  userId?: string;
  name?: string;
  isDeleted?: boolean;
  isTemporary?: boolean;
  createdAt?: string;
  lastMessageAt?: string;
}

interface MessageRow {
  id: string;
  threadId?: string;
  role: string;
  createdAt: string;
  content?: string;
}

export interface PastChatDeps {
  /** The hashed user id of the server session. Never from the arguments. */
  userId: () => Promise<string>;
  /** The chat this turn runs in: never a result. */
  currentThreadId: string;
  /** A query in ONE partition. `partitionKey` is always the session user id. */
  query: <T>(spec: SqlQuerySpec, partitionKey: string) => Promise<{ resources: T[]; requestCharge: number }>;
  /** Point read of a row in ONE partition; undefined when it does not exist. */
  readThread: (id: string, partitionKey: string) => Promise<{ resource?: ThreadRow; requestCharge: number }>;
  /** Telemetry: mode, counts, RU and duration. No message content, no user identity. */
  log?: (message: string, data: Record<string, unknown>) => void;
  now?: () => number;
}

export interface PastChatHit {
  /** Title, id and link of the chat; left out inside one chat (see `chat`). */
  title?: string;
  threadId?: string;
  link?: string;
  date?: string;
  role?: string;
  excerpt?: string;
  lastMessageAt?: string;
}

export interface PastChatSearchResult {
  mode: PastChatMode;
  keywords: string[];
  results?: PastChatHit[];
  chat?: { title: string; threadId: string; link: string };
  messages?: Array<{ date: string; role: string; content: string }>;
  truncated?: boolean;
  note?: string;
}

const NO_MATCH_NOTE =
  "No match. Try other keywords: synonyms, the other language (German or English), a shorter word stem or fewer keywords.";

const UNTITLED = "(untitled chat)";

function shown(thread: ThreadRow | undefined): thread is ThreadRow {
  return !!thread && !thread.isDeleted && thread.isTemporary !== true;
}

function cut(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text, cut: false };
  return { text: `${text.slice(0, max)} […]`, cut: true };
}

/** Runs one call of the tool. */
export async function runPastChatSearch(
  args: PastChatSearchArgs,
  deps: PastChatDeps,
  budget: PastChatCallBudget,
): Promise<PastChatSearchResult> {
  const plan = planPastChatSearch(args);
  budget.take(plan.mode);

  const userId = await deps.userId();
  if (!userId) throw new Error("search_past_chats: no user in the session");
  const now = deps.now ?? Date.now;
  const started = now();
  let requestCharge = 0;
  let queries = 0;
  const query = async <T>(spec: SqlQuerySpec): Promise<T[]> => {
    const r = await deps.query<T>(spec, userId);
    requestCharge += r.requestCharge ?? 0;
    queries++;
    return r.resources;
  };

  let result: PastChatSearchResult;
  let excludedThreads: number | undefined;
  try {
    if (plan.mode === "titles") {
      const rows = await query<ThreadRow>(buildTitleQuery(plan, deps.currentThreadId));
      result = {
        mode: plan.mode,
        keywords: plan.keywords,
        results: rows.map((t) => ({
          title: t.name || UNTITLED,
          threadId: t.id,
          link: chatLink(t.id),
          ...(t.lastMessageAt || t.createdAt ? { lastMessageAt: t.lastMessageAt ?? t.createdAt } : {}),
        })),
      };
      if (rows.length === 0) {
        result.note = `${NO_MATCH_NOTE} Titles are short: if titles give nothing, search the message contents with scope "messages".`;
      }
    } else if (plan.mode === "messages") {
      const excluded = await query<string>(buildExcludedThreadsQuery());
      excludedThreads = excluded.length;
      const inQuery = excluded.length <= MAX_EXCLUDED_THREADS_IN_QUERY ? excluded : undefined;
      const rows = await query<MessageRow>(buildAllMessagesQuery(plan, deps.currentThreadId, inQuery));
      const threadIds = [...new Set(rows.map((r) => r.threadId).filter((id): id is string => !!id))];
      const threads = new Map<string, ThreadRow>();
      if (threadIds.length > 0) {
        for (const t of await query<ThreadRow>(buildThreadLookupQuery(threadIds))) threads.set(t.id, t);
      }
      const results: PastChatHit[] = [];
      for (const r of rows) {
        const thread = r.threadId ? threads.get(r.threadId) : undefined;
        // A chat that is gone, deleted or temporary is never shown.
        if (!shown(thread) || thread.id === deps.currentThreadId) continue;
        results.push({
          title: thread.name || UNTITLED,
          threadId: thread.id,
          link: chatLink(thread.id),
          date: r.createdAt,
          role: r.role,
          excerpt: makeExcerpt(r.content ?? "", plan.keywords),
        });
      }
      result = { mode: plan.mode, keywords: plan.keywords, results };
      if (results.length === 0) result.note = NO_MATCH_NOTE;
    } else {
      const threadId = plan.threadId!;
      const read = await deps.readThread(threadId, userId);
      requestCharge += read.requestCharge ?? 0;
      queries++;
      const thread = read.resource;
      // Same partition = the user's own row; the checks drop other row types,
      // deleted and temporary chats, and the chat of this turn.
      if (
        !thread ||
        thread.type !== THREAD_TYPE ||
        (thread.userId !== undefined && thread.userId !== userId) ||
        !shown(thread) ||
        thread.id === deps.currentThreadId
      ) {
        throw new ToolUserError(
          "search_past_chats: no earlier chat of the user has this threadId (the current chat is not searched). Use a threadId from a title search.",
        );
      }
      const chat = { title: thread.name || UNTITLED, threadId: thread.id, link: chatLink(thread.id) };
      const rows = await query<MessageRow>(buildThreadMessagesQuery(plan));
      if (plan.mode === "thread-search") {
        result = {
          mode: plan.mode,
          keywords: plan.keywords,
          chat,
          results: rows.map((r) => ({
            date: r.createdAt,
            role: r.role,
            excerpt: makeExcerpt(r.content ?? "", plan.keywords),
          })),
        };
        if (rows.length === 0) {
          result.note = `${NO_MATCH_NOTE} Or call again with this threadId and no keywords to read the chat.`;
        }
      } else {
        // Newest first from the query; keep the newest that fit, show oldest first.
        let truncated = rows.length > READ_MAX_MESSAGES;
        let total = 0;
        const kept: Array<{ date: string; role: string; content: string }> = [];
        for (const r of rows.slice(0, READ_MAX_MESSAGES)) {
          const clean = cut(stripProvenanceMarkers(r.content ?? "").trim(), READ_MAX_MESSAGE_CHARS);
          if (clean.cut) truncated = true;
          if (total + clean.text.length > READ_MAX_CHARS && kept.length > 0) {
            truncated = true;
            break;
          }
          total += clean.text.length;
          kept.push({ date: r.createdAt, role: r.role, content: clean.text });
        }
        kept.reverse();
        result = { mode: plan.mode, keywords: plan.keywords, chat, messages: kept, truncated };
        if (truncated) {
          result.note =
            "Only the newest part of this chat is shown, and long messages are cut. Call again with this threadId and keywords to find older parts.";
        } else if (kept.length === 0) {
          result.note = "This chat has no messages.";
        }
      }
    }
  } finally {
    deps.log?.("search_past_chats: done", {
      mode: plan.mode,
      keywordCount: plan.keywords.length,
      dateFilter: !!(plan.fromIso || plan.toIsoExclusive),
      limit: plan.limit,
      queries,
      ...(excludedThreads !== undefined ? { excludedThreads } : {}),
      requestCharge: Math.round(requestCharge * 100) / 100,
      durationMs: now() - started,
    });
  }
  return result;
}
