import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/features/common/services/logger", () => ({
  logInfo: vi.fn(),
  logWarn: vi.fn(),
  logError: vi.fn(),
  logDebug: vi.fn(),
}));

vi.mock("@/features/auth-page/helpers", () => ({
  userHashedId: vi.fn(async () => "session-user"),
  getCurrentUser: vi.fn(async () => ({ name: "Test", email: "test@example.com", isAdmin: false, token: "tok" })),
}));

// buildToolset pulls in the other tools; keep their heavy deps out.
vi.mock("@/features/persona-page/persona-services/persona-service", () => ({
  FindPersonaByID: vi.fn(),
  FindAllPersonaForCurrentUser: vi.fn(),
}));

const fetchAll = vi.fn(async () => ({ resources: [] as unknown[], requestCharge: 3 }));
const query = vi.fn((_spec: unknown, _options: unknown) => ({ fetchAll }));
const read = vi.fn(async () => ({ resource: undefined, requestCharge: 1 }));
const item = vi.fn((_id: string, _pk: string) => ({ read }));
vi.mock("@/features/common/services/cosmos", () => ({
  HistoryContainer: () => ({ items: { query }, item }),
}));

import { cosmosPastChatDeps, searchPastChatsTool, SEARCH_PAST_CHATS_DESCRIPTION } from "../search-past-chats";
import { buildToolset } from "../registry";
import { toolJsonSchema } from "../../copilot-runtime/tool-adapter";
import type { ToolContext } from "../tool-context";

const ctx = (overrides: Partial<ToolContext> = {}): ToolContext => ({
  user: "ignored-by-the-tool",
  threadId: "cur-1",
  threadDocumentIds: [],
  personaDocumentIds: [],
  defaultTools: {},
  extensions: [],
  ...overrides,
});

type Exec = (args: unknown, options: unknown) => Promise<unknown>;
const exec = (t: { execute?: unknown }, args: unknown) =>
  (t.execute as Exec)(args, { toolCallId: "c", messages: [] });

describe("searchPastChatsTool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("queries Cosmos in the session user's partition only", async () => {
    await exec(searchPastChatsTool(ctx()), { keywords: ["budget"], scope: "messages" });
    expect(query).toHaveBeenCalled();
    for (const [, options] of query.mock.calls) {
      expect(options).toEqual({ partitionKey: "session-user" });
    }
  });

  it("point-reads the thread in the session user's partition", async () => {
    await expect(exec(searchPastChatsTool(ctx()), { threadId: "t-1" })).rejects.toThrow(/no earlier chat/);
    expect(item).toHaveBeenCalledWith("t-1", "session-user");
    expect(query).not.toHaveBeenCalled();
  });

  it("the deps refuse a call without a partition key", async () => {
    await expect(cosmosPastChatDeps.query({ query: "SELECT 1" }, "")).rejects.toThrow(/partition key/);
    await expect(cosmosPastChatDeps.readThread("t-1", "")).rejects.toThrow(/partition key/);
  });

  it("counts calls per toolset (one per turn)", async () => {
    const t = searchPastChatsTool(ctx());
    for (let i = 0; i < 3; i++) await exec(t, { keywords: ["budget"], scope: "messages" });
    await expect(exec(t, { keywords: ["budget"], scope: "messages" })).rejects.toThrow(/scope "messages"/);
    // The next turn builds a new toolset and starts again.
    await expect(exec(searchPastChatsTool(ctx()), { keywords: ["budget"], scope: "messages" })).resolves.toBeDefined();
  });

  it("has a fixed description and schema (prompt cache)", async () => {
    const a = searchPastChatsTool(ctx({ threadId: "a" }));
    const b = searchPastChatsTool(ctx({ threadId: "b", user: "other" }));
    expect(a.description).toBe(SEARCH_PAST_CHATS_DESCRIPTION);
    expect(b.description).toBe(a.description);
    expect(JSON.stringify(await toolJsonSchema(b as never))).toBe(JSON.stringify(await toolJsonSchema(a as never)));
    expect(SEARCH_PAST_CHATS_DESCRIPTION).toMatch(/German and English/);
    expect(SEARCH_PAST_CHATS_DESCRIPTION).toMatch(/current chat is never searched/);
  });
});

describe("buildToolset: search_past_chats", () => {
  const saved = process.env.SEARCH_PAST_CHATS_ENABLED;
  afterEach(() => {
    if (saved === undefined) delete process.env.SEARCH_PAST_CHATS_ENABLED;
    else process.env.SEARCH_PAST_CHATS_ENABLED = saved;
  });

  it("is always present at the top level by default", async () => {
    delete process.env.SEARCH_PAST_CHATS_ENABLED;
    expect(Object.keys(await buildToolset(ctx()))).toContain("search_past_chats");
    expect(Object.keys(await buildToolset(ctx({ threadDocumentIds: ["d1"] })))).toContain("search_past_chats");
  });

  it("is absent when turned off and below the top level", async () => {
    process.env.SEARCH_PAST_CHATS_ENABLED = "false";
    expect(Object.keys(await buildToolset(ctx()))).not.toContain("search_past_chats");
    delete process.env.SEARCH_PAST_CHATS_ENABLED;
    expect(Object.keys(await buildToolset(ctx({ depth: 1 })))).not.toContain("search_past_chats");
  });
});
