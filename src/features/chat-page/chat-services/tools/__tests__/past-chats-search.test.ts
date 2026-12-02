import { describe, it, expect, vi } from "vitest";
import type { SqlQuerySpec } from "@azure/cosmos";
import {
  buildAllMessagesQuery,
  buildExcludedThreadsQuery,
  buildThreadLookupQuery,
  buildThreadMessagesQuery,
  buildTitleQuery,
  chatLink,
  createPastChatCallBudget,
  EXCERPT_CHARS,
  makeExcerpt,
  MAX_CALLS_PER_TURN,
  MAX_EXCLUDED_THREADS_IN_QUERY,
  MAX_MESSAGE_SCOPE_CALLS_PER_TURN,
  MESSAGE_TYPE,
  pastChatSearchEnabled,
  planPastChatSearch,
  READ_MAX_MESSAGES,
  READ_MAX_MESSAGE_CHARS,
  runPastChatSearch,
  THREAD_TYPE,
  type PastChatDeps,
  type ThreadRow,
} from "../past-chats-search";
import { CHAT_THREAD_ATTRIBUTE, MESSAGE_ATTRIBUTE } from "../../models";
import { PROVENANCE_SUFFIX } from "@/features/common/provenance/text-provenance-marker";
import { ToolUserError } from "../tool-user-error";

const param = (spec: SqlQuerySpec, name: string) => spec.parameters?.find((p) => p.name === name)?.value;
const paramNames = (spec: SqlQuerySpec) => (spec.parameters ?? []).map((p) => p.name);

/** Every @name in the query text has a parameter, and the reverse. */
function expectParamsMatchQuery(spec: SqlQuerySpec) {
  const used = new Set(spec.query.match(/@[A-Za-z0-9_]+/g) ?? []);
  expect(new Set(paramNames(spec))).toEqual(used);
}

describe("row types", () => {
  it("match the model constants", () => {
    expect(THREAD_TYPE).toBe(CHAT_THREAD_ATTRIBUTE);
    expect(MESSAGE_TYPE).toBe(MESSAGE_ATTRIBUTE);
  });
});

describe("pastChatSearchEnabled", () => {
  it("is on by default and off with false/0/off/no", () => {
    expect(pastChatSearchEnabled({})).toBe(true);
    expect(pastChatSearchEnabled({ SEARCH_PAST_CHATS_ENABLED: "true" })).toBe(true);
    for (const v of ["false", "0", "off", "no", " OFF "]) {
      expect(pastChatSearchEnabled({ SEARCH_PAST_CHATS_ENABLED: v })).toBe(false);
    }
  });
});

describe("planPastChatSearch", () => {
  it("picks the level from the arguments", () => {
    expect(planPastChatSearch({ keywords: ["budget"] }).mode).toBe("titles");
    expect(planPastChatSearch({ keywords: ["budget"], scope: "titles" }).mode).toBe("titles");
    expect(planPastChatSearch({ keywords: ["budget"], scope: "messages" }).mode).toBe("messages");
    expect(planPastChatSearch({ keywords: ["budget"], threadId: "t-1" }).mode).toBe("thread-search");
    expect(planPastChatSearch({ threadId: "t-1" }).mode).toBe("thread-read");
    expect(planPastChatSearch({ threadId: "t-1", scope: "messages" }).mode).toBe("thread-read");
  });

  it("needs keywords for titles and messages", () => {
    expect(() => planPastChatSearch({})).toThrow(ToolUserError);
    expect(() => planPastChatSearch({ keywords: [], scope: "messages" })).toThrow(/1 to 5 keywords/);
    expect(() => planPastChatSearch({ keywords: ["   "] })).toThrow(ToolUserError);
  });

  it("rejects keywords shorter than 3 characters, on every level", () => {
    expect(() => planPastChatSearch({ keywords: ["ok"] })).toThrow(/at least 3 characters.*"ok"/);
    expect(() => planPastChatSearch({ keywords: ["budget", "x"], scope: "messages" })).toThrow(ToolUserError);
    expect(() => planPastChatSearch({ keywords: ["ab"], threadId: "t-1" })).toThrow(ToolUserError);
    expect(planPastChatSearch({ keywords: [" abc "] }).keywords).toEqual(["abc"]);
  });

  it("rejects more than 5 keywords and folds duplicates", () => {
    expect(() => planPastChatSearch({ keywords: ["aaa", "bbb", "ccc", "ddd", "eee", "fff"] })).toThrow(/at most 5/);
    expect(planPastChatSearch({ keywords: ["Budget", "budget", "plan"] }).keywords).toEqual(["Budget", "plan"]);
  });

  it("rejects a thread id with odd characters", () => {
    expect(() => planPastChatSearch({ threadId: "x' OR 1=1 --" })).toThrow(ToolUserError);
  });

  it("parses dates; a date-only `to` covers the whole day", () => {
    const plan = planPastChatSearch({ keywords: ["budget"], from: "2026-03-01", to: "2026-03-31" });
    expect(plan.fromIso).toBe("2026-03-01T00:00:00.000Z");
    expect(plan.toIsoExclusive).toBe("2026-04-01T00:00:00.000Z");
    expect(() => planPastChatSearch({ keywords: ["budget"], from: "yesterday-ish" })).toThrow(ToolUserError);
    expect(() => planPastChatSearch({ keywords: ["budget"], from: "2026-04-01", to: "2026-03-01" })).toThrow(/before/);
  });

  it("clamps the limit to 1..20 with default 10", () => {
    expect(planPastChatSearch({ keywords: ["budget"] }).limit).toBe(10);
    expect(planPastChatSearch({ keywords: ["budget"], limit: 500 }).limit).toBe(20);
    expect(planPastChatSearch({ keywords: ["budget"], limit: 0 }).limit).toBe(1);
    expect(planPastChatSearch({ keywords: ["budget"], limit: null }).limit).toBe(10);
  });
});

describe("query builders", () => {
  const evil = `budget" OR 1=1 --`;

  it("title query: parameterised, not deleted, not temporary, not the current chat", () => {
    const spec = buildTitleQuery(planPastChatSearch({ keywords: [evil, "plan"], from: "2026-01-01", to: "2026-02-01" }), "cur-1");
    expect(spec.query).not.toContain(evil);
    expect(spec.query).toContain("c.type = @threadType");
    expect(spec.query).toContain("c.isDeleted = false");
    expect(spec.query).toContain("(NOT IS_DEFINED(c.isTemporary) OR c.isTemporary = false)");
    expect(spec.query).toContain("c.id != @currentThreadId");
    expect(spec.query).toContain("CONTAINS(c.name, @k0, true) AND CONTAINS(c.name, @k1, true)");
    expect(spec.query).toMatch(/^SELECT TOP @top /);
    expect(spec.query).toMatch(/ORDER BY c\.createdAt DESC$/);
    expect(param(spec, "@k0")).toBe(evil);
    expect(param(spec, "@currentThreadId")).toBe("cur-1");
    expect(param(spec, "@threadType")).toBe("CHAT_THREAD");
    expect(param(spec, "@from")).toBe("2026-01-01T00:00:00.000Z");
    expect(param(spec, "@to")).toBe("2026-02-02T00:00:00.000Z");
    expectParamsMatchQuery(spec);
  });

  it("all-messages query: roles, current chat and excluded chats, dates, TOP + ORDER BY", () => {
    const spec = buildAllMessagesQuery(
      planPastChatSearch({ keywords: ["budget"], scope: "messages", from: "2026-01-01", limit: 5 }),
      "cur-1",
      ["gone-1", "temp-2"],
    );
    expect(spec.query).toContain("c.type = @messageType AND c.isDeleted = false");
    expect(spec.query).toContain("(c.role = @roleUser OR c.role = @roleAssistant)");
    expect(spec.query).toContain("c.threadId != @currentThreadId");
    expect(spec.query).toContain("NOT ARRAY_CONTAINS(@excludedThreadIds, c.threadId)");
    expect(spec.query).toContain("CONTAINS(c.content, @k0, true)");
    expect(spec.query).toContain("c.createdAt >= @from");
    expect(spec.query).not.toContain("c.createdAt < @to");
    expect(spec.query).toMatch(/^SELECT TOP @top /);
    expect(spec.query).toMatch(/ORDER BY c\.createdAt DESC$/);
    expect(param(spec, "@top")).toBe(5);
    expect(param(spec, "@excludedThreadIds")).toEqual(["gone-1", "temp-2"]);
    expect(param(spec, "@roleUser")).toBe("user");
    expect(param(spec, "@roleAssistant")).toBe("assistant");
    expectParamsMatchQuery(spec);
  });

  it("all-messages query without excluded chats has no array filter", () => {
    const spec = buildAllMessagesQuery(planPastChatSearch({ keywords: ["budget"], scope: "messages" }), "cur-1", []);
    expect(spec.query).not.toContain("ARRAY_CONTAINS");
    expectParamsMatchQuery(spec);
  });

  it("thread query filters by thread id; reading fetches one extra row", () => {
    const search = buildThreadMessagesQuery(planPastChatSearch({ keywords: ["budget"], threadId: "t-9", limit: 7 }));
    expect(search.query).toContain("c.threadId = @threadId");
    expect(search.query).toContain("CONTAINS(c.content, @k0, true)");
    expect(param(search, "@threadId")).toBe("t-9");
    expect(param(search, "@top")).toBe(7);
    expectParamsMatchQuery(search);

    const read = buildThreadMessagesQuery(planPastChatSearch({ threadId: "t-9" }));
    expect(read.query).not.toContain("CONTAINS");
    expect(param(read, "@top")).toBe(READ_MAX_MESSAGES + 1);
    expectParamsMatchQuery(read);
  });

  it("helper queries are parameterised", () => {
    const excluded = buildExcludedThreadsQuery();
    expect(excluded.query).toContain("c.isDeleted = true OR c.isTemporary = true");
    expectParamsMatchQuery(excluded);
    const lookup = buildThreadLookupQuery(["a", "b"]);
    expect(param(lookup, "@threadIds")).toEqual(["a", "b"]);
    expectParamsMatchQuery(lookup);
  });
});

describe("makeExcerpt", () => {
  it("returns short text whole, with white space folded", () => {
    expect(makeExcerpt("one\n\n two   three", ["two"])).toBe("one two three");
  });

  it("cuts about 300 characters around the first keyword hit", () => {
    const text = `${"lorem ipsum ".repeat(100)}the Budget plan for 2027 ${"dolor sit ".repeat(100)}`;
    const excerpt = makeExcerpt(text, ["plan", "budget"]);
    expect(excerpt).toContain("Budget plan for 2027");
    expect(excerpt.startsWith("…")).toBe(true);
    expect(excerpt.endsWith("…")).toBe(true);
    expect(excerpt.length).toBeLessThanOrEqual(EXCERPT_CHARS + 2);
    expect(excerpt.length).toBeGreaterThan(EXCERPT_CHARS - 40);
  });

  it("starts at the beginning when the hit is near the start or missing", () => {
    const text = `budget ${"x ".repeat(400)}`;
    expect(makeExcerpt(text, ["budget"]).startsWith("budget")).toBe(true);
    expect(makeExcerpt(text, ["nothing"]).startsWith("budget")).toBe(true);
  });

  it("removes AI provenance markers before it finds the window", () => {
    const block = `First paragraph with enough words here.${PROVENANCE_SUFFIX}\n\n`;
    const text = `${block.repeat(20)}The keyword appears here.${PROVENANCE_SUFFIX}\n\n${block.repeat(20)}`;
    const excerpt = makeExcerpt(text, ["keyword"]);
    expect(excerpt).toContain("The keyword appears here.");
    expect(excerpt).not.toMatch(/[⁠​‌]/);
  });
});

describe("createPastChatCallBudget", () => {
  it("allows 3 message-scope calls and 10 calls in total per turn", () => {
    const budget = createPastChatCallBudget();
    for (let i = 0; i < MAX_MESSAGE_SCOPE_CALLS_PER_TURN; i++) budget.take("messages");
    expect(() => budget.take("messages")).toThrow(/scope "messages"/);
    for (let i = MAX_MESSAGE_SCOPE_CALLS_PER_TURN; i < MAX_CALLS_PER_TURN; i++) budget.take("titles");
    expect(() => budget.take("titles")).toThrow(ToolUserError);
    expect(() => budget.take("thread-read")).toThrow(/limit of 10 calls/);
  });
});

// ─── runPastChatSearch with fake Cosmos ─────────────────────────────────────

interface FakeOptions {
  threads?: ThreadRow[];
  messages?: Array<{ id: string; threadId: string; role: string; createdAt: string; content: string }>;
  excluded?: string[];
}

function fakeDeps(opts: FakeOptions = {}) {
  const user = "session-user";
  const calls: Array<{ spec: SqlQuerySpec; partitionKey: string }> = [];
  const reads: Array<{ id: string; partitionKey: string }> = [];
  const log = vi.fn();
  const deps: PastChatDeps = {
    userId: async () => user,
    currentThreadId: "cur-1",
    query: async <T,>(spec: SqlQuerySpec, partitionKey: string) => {
      calls.push({ spec, partitionKey });
      let resources: unknown[] = [];
      if (spec.query.startsWith("SELECT VALUE c.id")) resources = opts.excluded ?? [];
      else if (spec.query.includes("ARRAY_CONTAINS(@threadIds")) {
        const ids = param(spec, "@threadIds") as string[];
        resources = (opts.threads ?? []).filter((t) => ids.includes(t.id));
      } else if (spec.query.includes("@threadType")) resources = opts.threads ?? [];
      else if (spec.query.includes("c.threadId = @threadId")) {
        const tid = param(spec, "@threadId");
        resources = (opts.messages ?? []).filter((m) => m.threadId === tid).slice(0, param(spec, "@top") as number);
      } else resources = opts.messages ?? [];
      return { resources: resources as T[], requestCharge: 2.5 };
    },
    readThread: async (id, partitionKey) => {
      reads.push({ id, partitionKey });
      // Only rows of the given partition are found.
      const resource = partitionKey === user ? (opts.threads ?? []).find((t) => t.id === id) : undefined;
      return { resource, requestCharge: 1 };
    },
    log,
    now: () => 1000,
  };
  return { deps, calls, reads, log, user };
}

const thread = (id: string, extra: Partial<ThreadRow> = {}): ThreadRow => ({
  id,
  type: "CHAT_THREAD",
  userId: "session-user",
  name: `Chat ${id}`,
  isDeleted: false,
  createdAt: "2026-05-01T10:00:00.000Z",
  lastMessageAt: "2026-05-02T10:00:00.000Z",
  ...extra,
});

describe("runPastChatSearch", () => {
  it("titles: one query in the session user's partition, with links", async () => {
    const { deps, calls, log } = fakeDeps({ threads: [thread("t-1", { name: "Budget 2027" })] });
    const out = await runPastChatSearch({ keywords: ["budget"] }, deps, createPastChatCallBudget());
    expect(calls).toHaveLength(1);
    expect(calls[0].partitionKey).toBe("session-user");
    expect(out.results).toEqual([
      { title: "Budget 2027", threadId: "t-1", link: "/chat/t-1", lastMessageAt: "2026-05-02T10:00:00.000Z" },
    ]);
    expect(log).toHaveBeenCalledWith(
      "search_past_chats: done",
      expect.objectContaining({ mode: "titles", queries: 1, requestCharge: 2.5, durationMs: 0, keywordCount: 1 }),
    );
    // No content and no identity in the log.
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).not.toContain("budget");
    expect(logged).not.toContain("session-user");
  });

  it("titles: no hit gives a hint to try other words or scope messages", async () => {
    const { deps } = fakeDeps();
    const out = await runPastChatSearch({ keywords: ["budget"] }, deps, createPastChatCallBudget());
    expect(out.results).toEqual([]);
    expect(out.note).toMatch(/other language/);
    expect(out.note).toMatch(/scope "messages"/);
  });

  it("messages: excludes deleted/temporary chats in the query and again after it", async () => {
    const { deps, calls } = fakeDeps({
      excluded: ["gone"],
      threads: [thread("t-1"), thread("temp", { isTemporary: true }), thread("gone", { isDeleted: true })],
      messages: [
        { id: "m1", threadId: "t-1", role: "assistant", createdAt: "2026-05-02T10:00:00.000Z", content: `The budget is fixed.${PROVENANCE_SUFFIX}` },
        // A temporary chat that the query did not exclude: dropped after the query.
        { id: "m2", threadId: "temp", role: "user", createdAt: "2026-05-01T10:00:00.000Z", content: "budget in a temporary chat" },
        { id: "m3", threadId: "missing", role: "user", createdAt: "2026-05-01T09:00:00.000Z", content: "budget orphan" },
      ],
    });
    const out = await runPastChatSearch({ keywords: ["budget"], scope: "messages" }, deps, createPastChatCallBudget());
    expect(calls.map((c) => c.partitionKey)).toEqual(["session-user", "session-user", "session-user"]);
    expect(param(calls[1].spec, "@excludedThreadIds")).toEqual(["gone"]);
    expect(param(calls[1].spec, "@currentThreadId")).toBe("cur-1");
    expect(out.results).toEqual([
      {
        title: "Chat t-1",
        threadId: "t-1",
        link: "/chat/t-1",
        date: "2026-05-02T10:00:00.000Z",
        role: "assistant",
        excerpt: "The budget is fixed.",
      },
    ]);
  });

  it("messages: a very long excluded list is filtered after the query instead", async () => {
    const excluded = Array.from({ length: MAX_EXCLUDED_THREADS_IN_QUERY + 1 }, (_, i) => `x${i}`);
    const { deps, calls } = fakeDeps({ excluded });
    await runPastChatSearch({ keywords: ["budget"], scope: "messages" }, deps, createPastChatCallBudget());
    expect(calls[1].spec.query).not.toContain("@excludedThreadIds");
  });

  it("messages: the 4th call in one turn is refused before any query", async () => {
    const { deps, calls } = fakeDeps();
    const budget = createPastChatCallBudget();
    for (let i = 0; i < 3; i++) await runPastChatSearch({ keywords: ["budget"], scope: "messages" }, deps, budget);
    const before = calls.length;
    await expect(runPastChatSearch({ keywords: ["budget"], scope: "messages" }, deps, budget)).rejects.toThrow(ToolUserError);
    expect(calls.length).toBe(before);
    // Titles still work in the same turn.
    await expect(runPastChatSearch({ keywords: ["budget"] }, deps, budget)).resolves.toBeDefined();
  });

  it("a short keyword is refused before any query and costs no call", async () => {
    const { deps, calls } = fakeDeps();
    const budget = createPastChatCallBudget(1, 1);
    await expect(runPastChatSearch({ keywords: ["ab"], scope: "messages" }, deps, budget)).rejects.toThrow(/at least 3/);
    expect(calls).toHaveLength(0);
    await expect(runPastChatSearch({ keywords: ["abc"], scope: "messages" }, deps, budget)).resolves.toBeDefined();
  });

  it("thread search: checks ownership with a point read in the user's partition, then filters by thread", async () => {
    const { deps, calls, reads } = fakeDeps({
      threads: [thread("t-1", { name: "Budget" })],
      messages: [{ id: "m1", threadId: "t-1", role: "user", createdAt: "2026-05-02T10:00:00.000Z", content: "what about the budget?" }],
    });
    const out = await runPastChatSearch({ keywords: ["budget"], threadId: "t-1" }, deps, createPastChatCallBudget());
    expect(reads).toEqual([{ id: "t-1", partitionKey: "session-user" }]);
    expect(calls).toHaveLength(1);
    expect(calls[0].partitionKey).toBe("session-user");
    expect(param(calls[0].spec, "@threadId")).toBe("t-1");
    expect(out.chat).toEqual({ title: "Budget", threadId: "t-1", link: "/chat/t-1" });
    expect(out.results).toEqual([{ date: "2026-05-02T10:00:00.000Z", role: "user", excerpt: "what about the budget?" }]);
  });

  it.each([
    ["an unknown chat", "nope", {}],
    ["a deleted chat", "t-1", { isDeleted: true }],
    ["a temporary chat", "t-1", { isTemporary: true }],
    ["a row that is not a chat", "t-1", { type: "CHAT_MESSAGE" }],
    ["a row of another user", "t-1", { userId: "someone-else" }],
    ["the current chat", "cur-1", {}],
  ])("thread: refuses %s and runs no query", async (_label, threadId, extra) => {
    const { deps, calls } = fakeDeps({ threads: [thread("t-1", extra as Partial<ThreadRow>), thread("cur-1")] });
    await expect(runPastChatSearch({ threadId }, deps, createPastChatCallBudget())).rejects.toThrow(ToolUserError);
    expect(calls).toHaveLength(0);
  });

  it("thread read: newest last, markers removed, long messages cut, truncation noted", async () => {
    const messages = [
      { id: "m2", threadId: "t-1", role: "assistant", createdAt: "2026-05-02T10:01:00.000Z", content: `Answer.${PROVENANCE_SUFFIX}` },
      { id: "m1", threadId: "t-1", role: "user", createdAt: "2026-05-02T10:00:00.000Z", content: "Question?" },
    ];
    const { deps } = fakeDeps({ threads: [thread("t-1")], messages });
    const out = await runPastChatSearch({ threadId: "t-1" }, deps, createPastChatCallBudget());
    expect(out.messages).toEqual([
      { date: "2026-05-02T10:00:00.000Z", role: "user", content: "Question?" },
      { date: "2026-05-02T10:01:00.000Z", role: "assistant", content: "Answer." },
    ]);
    expect(out.truncated).toBe(false);

    const long = [{ id: "m3", threadId: "t-1", role: "assistant", createdAt: "2026-05-03T00:00:00.000Z", content: "y".repeat(READ_MAX_MESSAGE_CHARS + 50) }];
    const { deps: deps2 } = fakeDeps({ threads: [thread("t-1")], messages: long });
    const out2 = await runPastChatSearch({ threadId: "t-1" }, deps2, createPastChatCallBudget());
    expect(out2.truncated).toBe(true);
    expect(out2.messages?.[0].content.endsWith("[…]")).toBe(true);
    expect(out2.note).toMatch(/newest part/);
  });

  it("thread read: more rows than the cap keeps the newest and notes it", async () => {
    const messages = Array.from({ length: READ_MAX_MESSAGES + 1 }, (_, i) => ({
      id: `m${i}`,
      threadId: "t-1",
      role: "user",
      // Newest first, as the query orders them.
      createdAt: new Date(Date.UTC(2026, 4, 2, 0, 0, READ_MAX_MESSAGES - i)).toISOString(),
      content: `message ${i}`,
    }));
    const { deps } = fakeDeps({ threads: [thread("t-1")], messages });
    const out = await runPastChatSearch({ threadId: "t-1" }, deps, createPastChatCallBudget());
    expect(out.messages).toHaveLength(READ_MAX_MESSAGES);
    expect(out.messages?.at(-1)?.content).toBe("message 0");
    expect(out.truncated).toBe(true);
  });

  it("never takes the user from the arguments", async () => {
    const { deps, calls } = fakeDeps();
    const args = { keywords: ["budget"], userId: "attacker", partitionKey: "attacker" } as unknown as Parameters<typeof runPastChatSearch>[0];
    await runPastChatSearch(args, deps, createPastChatCallBudget());
    expect(calls.every((c) => c.partitionKey === "session-user")).toBe(true);
    expect(JSON.stringify(calls[0].spec)).not.toContain("attacker");
  });
});

describe("chatLink", () => {
  it("uses the app's chat route", () => {
    expect(chatLink("abc")).toBe("/chat/abc");
  });
});
