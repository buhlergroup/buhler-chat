import { describe, it, expect, vi } from "vitest";
import { createHash } from "node:crypto";
import type { SqlQuerySpec } from "@azure/cosmos";
import {
  buildAllMessagesQuery,
  buildExcludedThreadsQuery,
  buildThreadLookupQuery,
  buildThreadMessagesQuery,
  buildTitleQuery,
  chatLink,
  createPastChatCallBudget,
  createScanGate,
  EXCERPT_CHARS,
  makeExcerpt,
  MAX_CALLS_PER_TURN,
  MAX_EXCLUDED_THREADS_IN_QUERY,
  MAX_MESSAGE_SCOPE_CALLS_PER_TURN,
  MESSAGE_TYPE,
  normalizeSearchText,
  PAST_CHAT_DATA_NOTE,
  pastChatMaxRequestCharge,
  pastChatSearchAllowed,
  pastChatSearchEnabled,
  planPastChatSearch,
  READ_MAX_CHARS,
  READ_MAX_MESSAGES,
  READ_MAX_MESSAGE_CHARS,
  runPastChatSearch,
  THREAD_TYPE,
  userKeyOf,
  type PastChatDeps,
  type PastChatQueryOptions,
  type ThreadRow,
} from "../past-chats-search";
import { CHAT_THREAD_ATTRIBUTE, MESSAGE_ATTRIBUTE } from "../../models";
import { PROVENANCE_SUFFIX } from "@/features/common/provenance/text-provenance-marker";
import { inlineResultLimit } from "../../copilot-runtime/inline-limit";
import { ToolUserError } from "../tool-user-error";

const param = (spec: SqlQuerySpec, name: string) => spec.parameters?.find((p) => p.name === name)?.value;
const paramNames = (spec: SqlQuerySpec) => (spec.parameters ?? []).map((p) => p.name);
const scope = { userId: "session-user", currentThreadId: "cur-1" };

/** Every @name in the query text has a parameter, and the reverse. */
function expectParamsMatchQuery(spec: SqlQuerySpec) {
  const used = new Set(spec.query.match(/@[A-Za-z0-9_]+/g) ?? []);
  expect(new Set(paramNames(spec))).toEqual(used);
}

/** The user filter is in the query, with the session user. */
function expectUserFilter(spec: SqlQuerySpec) {
  expect(spec.query).toContain("c.userId = @userId");
  expect(param(spec, "@userId")).toBe("session-user");
}

describe("row types", () => {
  it("match the model constants", () => {
    expect(THREAD_TYPE).toBe(CHAT_THREAD_ATTRIBUTE);
    expect(MESSAGE_TYPE).toBe(MESSAGE_ATTRIBUTE);
  });
});

describe("settings", () => {
  it("SEARCH_PAST_CHATS_ENABLED is on by default and off with false/0/off/no", () => {
    expect(pastChatSearchEnabled({})).toBe(true);
    expect(pastChatSearchEnabled({ SEARCH_PAST_CHATS_ENABLED: "true" })).toBe(true);
    for (const v of ["false", "0", "off", "no", " OFF "]) {
      expect(pastChatSearchEnabled({ SEARCH_PAST_CHATS_ENABLED: v })).toBe(false);
    }
  });

  it("SEARCH_PAST_CHATS_MAX_RU defaults to 1,000 and takes a positive number", () => {
    expect(pastChatMaxRequestCharge({})).toBe(1000);
    expect(pastChatMaxRequestCharge({ SEARCH_PAST_CHATS_MAX_RU: "400" })).toBe(400);
    expect(pastChatMaxRequestCharge({ SEARCH_PAST_CHATS_MAX_RU: "-1" })).toBe(1000);
    expect(pastChatMaxRequestCharge({ SEARCH_PAST_CHATS_MAX_RU: "x" })).toBe(1000);
  });
});

describe("userKeyOf", () => {
  it("is the sha256 hex of the e-mail, as the session's partition key", () => {
    expect(userKeyOf("a@example.com")).toBe(createHash("sha256").update("a@example.com").digest("hex"));
  });
});

describe("pastChatSearchAllowed", () => {
  const me = "me";
  it("allows a chat without extensions, also with another user's agent", () => {
    expect(pastChatSearchAllowed({ userKey: me, extensionOwnerIds: [] })).toBe(true);
    expect(pastChatSearchAllowed({ userKey: me, agentOwnerId: "other", extensionOwnerIds: [] })).toBe(true);
  });
  it("allows own extensions in an own or agent-less chat", () => {
    expect(pastChatSearchAllowed({ userKey: me, extensionOwnerIds: [me] })).toBe(true);
    expect(pastChatSearchAllowed({ userKey: me, agentOwnerId: me, extensionOwnerIds: [me, me] })).toBe(true);
  });
  it("refuses another user's agent with extensions or MCP tools", () => {
    expect(pastChatSearchAllowed({ userKey: me, agentOwnerId: "other", extensionOwnerIds: [me] })).toBe(false);
    expect(pastChatSearchAllowed({ userKey: me, agentOwnerId: "other", extensionOwnerIds: ["other"] })).toBe(false);
  });
  it("refuses any extension of another user", () => {
    expect(pastChatSearchAllowed({ userKey: me, extensionOwnerIds: [me, "other"] })).toBe(false);
  });
  it("refuses a temporary chat", () => {
    expect(pastChatSearchAllowed({ userKey: me, isTemporaryThread: true, extensionOwnerIds: [] })).toBe(false);
  });
});

describe("normalizeSearchText", () => {
  it("removes zero-width, format and control characters, folds white space, NFC", () => {
    expect(normalizeSearchText("bud​get")).toBe("budget");
    expect(normalizeSearchText("⁠bud‌‍get﻿")).toBe("budget");
    expect(normalizeSearchText("bud\u0007get")).toBe("budget");
    expect(normalizeSearchText("‮budget‬")).toBe("budget");
    expect(normalizeSearchText(" two \n\t words ")).toBe("two words");
    expect(normalizeSearchText("über")).toBe("über");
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
    expect(() => planPastChatSearch({ keywords: ["​⁠"] })).toThrow(ToolUserError);
  });

  it("allows 2-character keywords for titles and one chat, needs 3 for scope messages", () => {
    expect(planPastChatSearch({ keywords: ["AI"] }).keywords).toEqual(["AI"]);
    expect(planPastChatSearch({ keywords: ["AI"], threadId: "t-1" }).keywords).toEqual(["AI"]);
    expect(() => planPastChatSearch({ keywords: ["x"] })).toThrow(/at least 2 characters.*"x"/);
    expect(() => planPastChatSearch({ keywords: ["budget", "AI"], scope: "messages" })).toThrow(/at least 3 characters with scope "messages"/);
    expect(planPastChatSearch({ keywords: [" abc "] }).keywords).toEqual(["abc"]);
  });

  it("counts characters after removing zero-width and control characters", () => {
    expect(() => planPastChatSearch({ keywords: ["a​b"], scope: "messages" })).toThrow(/too short: "ab"/);
    expect(planPastChatSearch({ keywords: ["bud​get"] }).keywords).toEqual(["budget"]);
    expect(planPastChatSearch({ keywords: ["bud\u0000get"] }).keywords).toEqual(["budget"]);
    expect(planPastChatSearch({ keywords: ["über"] }).keywords).toEqual(["über"]);
  });

  it("rejects more than 5 keywords and folds duplicates (also after normalizing)", () => {
    expect(() => planPastChatSearch({ keywords: ["aaa", "bbb", "ccc", "ddd", "eee", "fff"] })).toThrow(/at most 5/);
    expect(planPastChatSearch({ keywords: ["Budget", "budget", "bud​get", "plan"] }).keywords).toEqual(["Budget", "plan"]);
  });

  it("does not echo more than 40 characters of a keyword", () => {
    const long = "y".repeat(150);
    let message = "";
    try {
      planPastChatSearch({ keywords: [long] });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/more than 100 characters/);
    expect(message).not.toContain("y".repeat(41));
  });

  it.each([["x' OR 1=1 --"], ["../x"], ["a b"], ["t​1"], ["x".repeat(129)]])(
    "rejects the thread id %j",
    (threadId) => {
      expect(() => planPastChatSearch({ threadId })).toThrow(ToolUserError);
    },
  );

  it("parses dates; a date-only `to` covers the whole day", () => {
    const plan = planPastChatSearch({ keywords: ["budget"], from: "2026-03-01", to: "2026-03-31" });
    expect(plan.fromIso).toBe("2026-03-01T00:00:00.000Z");
    expect(plan.toIsoExclusive).toBe("2026-04-01T00:00:00.000Z");
    expect(planPastChatSearch({ keywords: ["budget"], from: "2026-03-01T08:30:00+02:00" }).fromIso).toBe(
      "2026-03-01T06:30:00.000Z",
    );
    expect(() => planPastChatSearch({ keywords: ["budget"], from: "2026-04-01", to: "2026-03-01" })).toThrow(/before/);
  });

  it.each([["yesterday"], ["03/01/2026"], ["March 1, 2026"], ["2026-3-1"], ["1740787200000"], ["2026-13-45"]])(
    "rejects the date %j",
    (from) => {
      expect(() => planPastChatSearch({ keywords: ["budget"], from })).toThrow(/ISO date/);
    },
  );

  it("clamps the limit to 1..20 with default 10", () => {
    expect(planPastChatSearch({ keywords: ["budget"] }).limit).toBe(10);
    expect(planPastChatSearch({ keywords: ["budget"], limit: 500 }).limit).toBe(20);
    expect(planPastChatSearch({ keywords: ["budget"], limit: 0 }).limit).toBe(1);
    expect(planPastChatSearch({ keywords: ["budget"], limit: null }).limit).toBe(10);
    expect(planPastChatSearch({ keywords: ["budget"], limit: Number.NaN }).limit).toBe(10);
  });
});

describe("query builders", () => {
  const evil = `budget" OR 1=1 --`;

  it("title query: parameterised, user filter, not deleted, not temporary, not the current chat", () => {
    const spec = buildTitleQuery(planPastChatSearch({ keywords: [evil, "plan"], from: "2026-01-01", to: "2026-02-01" }), scope);
    expect(spec.query).not.toContain(evil);
    expectUserFilter(spec);
    expect(spec.query).toContain("c.type = @threadType");
    expect(spec.query).toContain("c.isDeleted = false");
    expect(spec.query).toContain("(NOT IS_DEFINED(c.isTemporary) OR c.isTemporary = false)");
    expect(spec.query).toContain("c.id != @currentThreadId");
    expect(spec.query).toContain("CONTAINS(c.name, @k0, true) AND CONTAINS(c.name, @k1, true)");
    expect(spec.query).toMatch(/^SELECT TOP @top /);
    expect(spec.query).toMatch(/ORDER BY c\.lastMessageAt DESC$/);
    expect(param(spec, "@k0")).toBe(evil);
    expect(param(spec, "@currentThreadId")).toBe("cur-1");
    expect(param(spec, "@threadType")).toBe("CHAT_THREAD");
    expect(param(spec, "@from")).toBe("2026-01-01T00:00:00.000Z");
    expect(param(spec, "@to")).toBe("2026-02-02T00:00:00.000Z");
    expectParamsMatchQuery(spec);
  });

  it("all-messages query: user filter, roles, no app rows, current and excluded chats, dates, TOP + ORDER BY", () => {
    const spec = buildAllMessagesQuery(
      planPastChatSearch({ keywords: ["budget"], scope: "messages", from: "2026-01-01", limit: 5 }),
      scope,
      ["gone-1", "temp-2"],
    );
    expectUserFilter(spec);
    expect(spec.query).toContain("c.type = @messageType");
    expect(spec.query).toContain("c.isDeleted = false");
    expect(spec.query).toContain("(c.role = @roleUser OR c.role = @roleAssistant)");
    expect(spec.query).toContain("(NOT IS_DEFINED(c.appMessage) OR c.appMessage = false)");
    expect(spec.query).toContain("NOT STARTSWITH(c.id, @sentinelPrefix)");
    expect(spec.query).toContain("c.threadId != @currentThreadId");
    expect(spec.query).toContain("NOT ARRAY_CONTAINS(@excludedThreadIds, c.threadId)");
    expect(spec.query).toContain("CONTAINS(c.content, @k0, true)");
    expect(spec.query).toContain("c.createdAt >= @from");
    expect(spec.query).not.toContain("c.createdAt < @to");
    expect(spec.query).toMatch(/^SELECT TOP @top /);
    expect(spec.query).toMatch(/ORDER BY c\.createdAt DESC$/);
    expect(param(spec, "@top")).toBe(5);
    expect(param(spec, "@excludedThreadIds")).toEqual(["gone-1", "temp-2"]);
    expect(param(spec, "@sentinelPrefix")).toBe("sentinel-");
    expectParamsMatchQuery(spec);
  });

  it("all-messages query without excluded chats has no array filter", () => {
    const spec = buildAllMessagesQuery(planPastChatSearch({ keywords: ["budget"], scope: "messages" }), scope, []);
    expect(spec.query).not.toContain("ARRAY_CONTAINS");
    expectParamsMatchQuery(spec);
  });

  it("thread query filters by thread id and user; reading fetches one extra row", () => {
    const search = buildThreadMessagesQuery(planPastChatSearch({ keywords: ["budget"], threadId: "t-9", limit: 7 }), scope);
    expectUserFilter(search);
    expect(search.query).toContain("c.threadId = @threadId");
    expect(search.query).toContain("CONTAINS(c.content, @k0, true)");
    expect(search.query).toContain("c.appMessage = false");
    expect(param(search, "@threadId")).toBe("t-9");
    expect(param(search, "@top")).toBe(7);
    expectParamsMatchQuery(search);

    const read = buildThreadMessagesQuery(planPastChatSearch({ threadId: "t-9" }), scope);
    expect(read.query).not.toContain("CONTAINS");
    expect(param(read, "@top")).toBe(READ_MAX_MESSAGES + 1);
    expectParamsMatchQuery(read);
  });

  it("helper queries are parameterised and filter by user", () => {
    const excluded = buildExcludedThreadsQuery(scope);
    expect(excluded.query).toContain("c.isDeleted = true OR c.isTemporary = true");
    expectUserFilter(excluded);
    expectParamsMatchQuery(excluded);
    const lookup = buildThreadLookupQuery(["a", "b"], scope);
    expect(param(lookup, "@threadIds")).toEqual(["a", "b"]);
    expectUserFilter(lookup);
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

  it("finds the window with NFD keywords in NFC text, and zero-width characters in the text", () => {
    const filler = "lorem ipsum ".repeat(60);
    expect(makeExcerpt(`${filler}Wir reden über Budget. ${filler}`, ["über"])).toContain("reden über Budget");
    expect(makeExcerpt(`${filler}the bud​get plan ${filler}`, ["budget"])).toContain("the budget plan");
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

describe("createScanGate", () => {
  it("lets 2 scans run at once and frees a slot on release (once)", () => {
    const gate = createScanGate(2);
    const a = gate.tryAcquire();
    const b = gate.tryAcquire();
    expect(a && b).toBeTruthy();
    expect(gate.tryAcquire()).toBeUndefined();
    a!();
    a!();
    expect(gate.tryAcquire()).toBeDefined();
    expect(gate.tryAcquire()).toBeUndefined();
  });
});

// ─── runPastChatSearch with fake Cosmos ─────────────────────────────────────

interface FakeOptions {
  threads?: ThreadRow[];
  messages?: Array<{ id: string; threadId: string; role: string; createdAt: string; content: string }>;
  excluded?: string[];
  /** Simulate the RU budget: these query kinds report stoppedEarly. */
  stopEarly?: Array<"excluded" | "messages">;
}

function fakeDeps(opts: FakeOptions = {}) {
  const user = "session-user";
  const calls: Array<{ spec: SqlQuerySpec; partitionKey: string; options?: PastChatQueryOptions }> = [];
  const reads: Array<{ id: string; partitionKey: string }> = [];
  const log = vi.fn();
  const deps: PastChatDeps = {
    userId: async () => user,
    currentThreadId: "cur-1",
    maxRequestCharge: 1000,
    query: async <T,>(spec: SqlQuerySpec, partitionKey: string, options?: PastChatQueryOptions) => {
      calls.push({ spec, partitionKey, options });
      let resources: unknown[] = [];
      let kind: "excluded" | "messages" | "other" = "other";
      if (spec.query.startsWith("SELECT VALUE c.id")) {
        kind = "excluded";
        resources = opts.excluded ?? [];
      } else if (spec.query.includes("ARRAY_CONTAINS(@threadIds")) {
        const ids = param(spec, "@threadIds") as string[];
        resources = (opts.threads ?? []).filter((t) => ids.includes(t.id));
      } else if (spec.query.includes("@threadType")) resources = opts.threads ?? [];
      else if (spec.query.includes("c.threadId = @threadId")) {
        const tid = param(spec, "@threadId");
        resources = (opts.messages ?? []).filter((m) => m.threadId === tid).slice(0, param(spec, "@top") as number);
      } else {
        kind = "messages";
        resources = opts.messages ?? [];
      }
      return { resources: resources as T[], requestCharge: 2.5, stoppedEarly: kind !== "other" && (opts.stopEarly ?? []).includes(kind) };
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
  it("titles: one query in the session user's partition, with links and the fixed note", async () => {
    const { deps, calls, log } = fakeDeps({ threads: [thread("t-1", { name: "Budget 2027" })] });
    const out = await runPastChatSearch({ keywords: ["budget"] }, deps, createPastChatCallBudget());
    expect(calls).toHaveLength(1);
    expect(calls[0].partitionKey).toBe("session-user");
    expect(param(calls[0].spec, "@userId")).toBe("session-user");
    expect(calls[0].options?.maxRequestCharge).toBe(1000);
    expect(out.note).toBe(PAST_CHAT_DATA_NOTE);
    expect(out.results).toEqual([
      { title: "Budget 2027", threadId: "t-1", link: "/chat/t-1", lastMessageAt: "2026-05-02T10:00:00.000Z" },
    ]);
    expect(log).toHaveBeenCalledWith(
      "search_past_chats: done",
      expect.objectContaining({ mode: "titles", queries: 1, requestCharge: 2.5, durationMs: 0, keywordCount: 1, partial: false }),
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
    expect(out.note).toBe(PAST_CHAT_DATA_NOTE);
    expect(out.hint).toMatch(/other languages the user writes in/);
    expect(out.hint).toMatch(/scope "messages"/);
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
    for (const c of calls) expect(param(c.spec, "@userId")).toBe("session-user");
    expect(param(calls[1].spec, "@excludedThreadIds")).toEqual(["gone"]);
    expect(param(calls[1].spec, "@currentThreadId")).toBe("cur-1");
    // The RU budget left after the first query goes to the second.
    expect(calls[1].options?.maxRequestCharge).toBe(997.5);
    expect(out.partial).toBeUndefined();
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

  it("messages: stopping at the RU budget gives a partial result with how far it searched", async () => {
    const { deps } = fakeDeps({
      threads: [thread("t-1")],
      messages: [{ id: "m1", threadId: "t-1", role: "user", createdAt: "2026-04-03T10:00:00.000Z", content: "budget" }],
      stopEarly: ["messages"],
    });
    const out = await runPastChatSearch({ keywords: ["budget"], scope: "messages" }, deps, createPastChatCallBudget());
    expect(out.partial).toBe(true);
    expect(out.hint).toMatch(/Partial result.*back to 2026-04-03.*from\/to/);
    expect(out.results).toHaveLength(1);

    const { deps: none } = fakeDeps({ stopEarly: ["messages"] });
    const empty = await runPastChatSearch({ keywords: ["budget"], scope: "messages" }, none, createPastChatCallBudget());
    expect(empty.hint).toMatch(/only the newest messages/);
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

  it("messages: busy when the process runs its maximum of scans; titles are not limited", async () => {
    const gate = createScanGate(1);
    const hold = gate.tryAcquire();
    const { deps, calls } = fakeDeps();
    const budget = createPastChatCallBudget(10, 3);
    await expect(
      runPastChatSearch({ keywords: ["budget"], scope: "messages" }, { ...deps, scanGate: gate }, budget),
    ).rejects.toThrow(/busy/);
    expect(calls).toHaveLength(0);
    await expect(runPastChatSearch({ keywords: ["budget"] }, { ...deps, scanGate: gate }, budget)).resolves.toBeDefined();
    hold!();
    // The busy call used no budget; the slot is freed after each call, also after an error.
    for (let i = 0; i < 3; i++) {
      await runPastChatSearch({ keywords: ["budget"], scope: "messages" }, { ...deps, scanGate: gate }, budget);
    }
    const failing = { ...deps, scanGate: gate, query: async () => Promise.reject(new Error("cosmos down")) };
    await expect(runPastChatSearch({ keywords: ["budget"], scope: "messages" }, failing, createPastChatCallBudget())).rejects.toThrow(/cosmos down/);
    expect(gate.tryAcquire()).toBeDefined();
  });

  it("passes the turn's abort signal to every query and the point read", async () => {
    const controller = new AbortController();
    const { deps, calls } = fakeDeps({ threads: [thread("t-1")] });
    const readSpy = vi.fn(deps.readThread);
    await runPastChatSearch({ keywords: ["budget"], scope: "messages" }, deps, createPastChatCallBudget(), { abortSignal: controller.signal });
    await runPastChatSearch({ threadId: "t-1" }, { ...deps, readThread: readSpy }, createPastChatCallBudget(), { abortSignal: controller.signal });
    for (const c of calls) expect(c.options?.abortSignal).toBe(controller.signal);
    expect(readSpy.mock.calls[0][2]).toEqual({ abortSignal: controller.signal });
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
    expect(out.note).toBe(PAST_CHAT_DATA_NOTE);
    expect(out.chat).toEqual({ title: "Budget", threadId: "t-1", link: "/chat/t-1" });
    expect(out.results).toEqual([{ date: "2026-05-02T10:00:00.000Z", role: "user", excerpt: "what about the budget?" }]);
  });

  it.each([
    ["an unknown chat", "nope", {}],
    ["a deleted chat", "t-1", { isDeleted: true }],
    ["a temporary chat", "t-1", { isTemporary: true }],
    ["a row that is not a chat", "t-1", { type: "CHAT_MESSAGE" }],
    ["a row of another user", "t-1", { userId: "someone-else" }],
    ["a row without a user", "t-1", { userId: undefined }],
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
    expect(out2.hint).toMatch(/newest part/);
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

  it("thread read: the worst-case result stays under the Copilot inline limit", async () => {
    // Multi-byte text with characters JSON escapes, in many long messages.
    const nasty = 'äöü€ "q" \\ \n'.repeat(1000);
    const messages = Array.from({ length: READ_MAX_MESSAGES + 1 }, (_, i) => ({
      id: `m${i}`,
      threadId: "t-1",
      role: i % 2 ? "user" : "assistant",
      createdAt: new Date(Date.UTC(2026, 4, 2, 0, 0, READ_MAX_MESSAGES - i)).toISOString(),
      content: nasty,
    }));
    const { deps } = fakeDeps({ threads: [thread("t-1", { name: "x".repeat(200) })], messages });
    const out = await runPastChatSearch({ threadId: "t-1" }, deps, createPastChatCallBudget());
    const chars = (out.messages ?? []).reduce((n, m) => n + m.content.length, 0);
    expect(chars).toBeLessThanOrEqual(READ_MAX_CHARS);
    expect(Buffer.byteLength(JSON.stringify(out), "utf8")).toBeLessThanOrEqual(inlineResultLimit({}));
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
