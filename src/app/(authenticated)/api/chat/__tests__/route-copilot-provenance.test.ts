// Copilot path: the system message the route builds is the same on two
// turns of one thread, also when the user pastes a marked AI answer.
// The mocks are the ones of route.test.ts, plus the Copilot runtime switch.
import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Heavy server-only modules ─────────────────────────────────────────────────
vi.mock("server-only", () => ({}));
// Agent skills: no skills in these tests (the store would reach Cosmos).
vi.mock("@/features/persona-page/persona-services/skills/persona-skill-store", () => ({
  loadUsableSkills: vi.fn(async () => []),
  loadUsableSkillsWithStatus: vi.fn(async () => ({ skills: [], unavailable: [] })),
  readSkillFile: vi.fn(),
}));
// SharePoint files for the model: none unless a test sets them.
const mockLoadUsableFileSources = vi.fn(async (..._a: unknown[]): Promise<unknown> => undefined);
vi.mock(
  "@/features/persona-page/persona-services/sharepoint-files/sharepoint-file-store",
  () => ({
    loadUsableFileSources: (...a: unknown[]) => mockLoadUsableFileSources(...a),
  }),
);
vi.mock("@/features/common/services/logger", () => ({
  logError: vi.fn(),
  logWarn: vi.fn(),
  logInfo: vi.fn(),
  logDebug: vi.fn(),
}));
vi.mock("@/features/theme/theme-config", () => ({
  CHAT_DEFAULT_SYSTEM_PROMPT: "You are a helpful assistant.",
}));

// ── Mocked route deps ─────────────────────────────────────────────────────────
const mockLoadThreadContext = vi.fn();
const mockResolveModelAndLimits = vi.fn();
const mockBuildToolset = vi.fn();
const mockPersistAssistant = vi.fn();
const mockResolveAzureModel = vi.fn();
const mockResolveProvider = vi.fn();
const mockFindAllExtensions = vi.fn();

const mockApplyDocumentHintPlacement = vi.fn((ctx: unknown) => ctx);
vi.mock("@/features/chat-page/chat-services/chat-api/thread-context", () => ({
  loadThreadContext: (...a: unknown[]) => mockLoadThreadContext(...a),
  // Pure and cheap, so the real one runs here: the route's call to it is part
  // of the behaviour these tests exercise, and a stub that returned the
  // context unchanged would hide a regression in the placement correction.
  applyDocumentHintPlacement: (...a: unknown[]) =>
    mockApplyDocumentHintPlacement(...a),
  AGENT_NOT_AVAILABLE_MESSAGE: "agent not available (test)",
}));
vi.mock("@/features/chat-page/chat-services/chat-api/model-selection", () => ({
  resolveModelAndLimits: (...a: unknown[]) => mockResolveModelAndLimits(...a),
}));
const mockRepairExtensionToolCall = vi.fn();
vi.mock("@/features/chat-page/chat-services/tools/registry", () => ({
  buildToolset: (...a: unknown[]) => mockBuildToolset(...a),
  repairExtensionToolCall: (...a: unknown[]) => mockRepairExtensionToolCall(...a),
}));
vi.mock("@/features/chat-page/chat-services/chat-api/persist-assistant", () => ({
  persistAssistantFromFinishEvent: (...a: unknown[]) => mockPersistAssistant(...a),
}));
vi.mock("@/features/chat-page/chat-services/models/provider", () => ({
  resolveAzureModel: (...a: unknown[]) => mockResolveAzureModel(...a),
}));
const mockRecordRealUsage = vi.fn(async () => undefined);
vi.mock(
  "@/features/chat-page/chat-services/chat-api/history-summary-service",
  () => ({
    recordHistoryCompactionRealUsage: (...a: unknown[]) =>
      mockRecordRealUsage(...(a as [])),
  }),
);
vi.mock("@/features/chat-page/chat-services/models/provider-seam", () => ({
  resolveProvider: (...a: unknown[]) => mockResolveProvider(...a),
  getFileIdsSignature: (ids: string[] | undefined) =>
    !ids || ids.length === 0 ? "" : [...new Set(ids)].sort().join(","),
}));
const mockEnsureContainer = vi.fn();
vi.mock(
  "@/features/chat-page/chat-services/code-interpreter-container",
  () => ({
    ensureCodeInterpreterContainer: (...a: unknown[]) =>
      mockEnsureContainer(...a),
  }),
);
const mockUpdateContainer = vi.fn(async () => ({ status: "OK" }));
vi.mock("@/features/chat-page/chat-services/chat-thread-service", () => ({
  UpdateChatTitle: vi.fn(async () => ({ status: "OK" })),
  UpdateChatThreadCodeInterpreterContainer: (...a: unknown[]) =>
    mockUpdateContainer(...(a as [])),
}));
vi.mock("@/features/extensions-page/extension-services/extension-runtime", () => ({
  resolveExtensionsForChat: (...a: unknown[]) => mockFindAllExtensions(...a),
}));

vi.mock("@/features/auth-page/helpers", () => ({
  userHashedId: vi.fn(async () => "test-user-hash"),
  getCurrentUser: vi.fn(async () => ({
    name: "Test User",
    email: "test@example.com",
    isAdmin: false,
  })),
}));

vi.mock(
  "@/features/chat-page/chat-services/chat-api/rate-limit-subject",
  () => ({
    resolveRateLimitSubject: vi.fn(async () => "user:test-user-hash"),
  }),
);

// Disable rate limit for the existing scenarios; one specific test re-enables it.
process.env.AZURECHAT_RATE_LIMIT_DISABLED = "1";

// ── ai SDK mock: streamText captures onFinish so we can fire it inline ────────
//
// `createUIMessageStream` / `createUIMessageStreamResponse` are deliberately
// NOT mocked: the route owns the stream now and writes its own parts into it
// before merging the model's, so the real wrapper is what makes the emitted
// SSE assertable. streamText's stream stands in as an empty one.
const mockConsumeStream = vi.fn(async () => undefined);
const mockToUIMessageStream = vi.fn(
  () =>
    new ReadableStream({
      start(controller) {
        controller.close();
      },
    }),
);
let capturedOnFinish: ((event: unknown) => void | Promise<void>) | undefined;

vi.mock("ai", async () => {
  const actual = await vi.importActual<typeof import("ai")>("ai");
  return {
    ...actual,
    streamText: vi.fn((options: { onEnd?: typeof capturedOnFinish }) => {
      capturedOnFinish = options.onEnd;
      return {
        consumeStream: mockConsumeStream,
        toUIMessageStream: mockToUIMessageStream,
        usage: Promise.resolve({ inputTokens: 10, outputTokens: 20 }),
        // `finalStep` carries the LAST step's own usage. The compaction notice
        // quotes prompt sizes, so it reads this and never the all-steps
        // roll-up on `usage` — which on a 2-step turn is twice a prompt.
        finalStep: Promise.resolve({
          usage: { inputTokens: 10, outputTokens: 20 },
        }),
      };
    }),
    convertToModelMessages: vi.fn(async () => []),
  };
});

vi.mock("@ai-sdk/azure", () => ({
  azure: {
    tools: {
      codeInterpreter: vi.fn(() => ({})),
      imageGeneration: vi.fn(() => ({})),
      webSearchPreview: vi.fn(() => ({})),
    },
  },
}));

// ── Copilot path on, the turn itself captured ────────────────────────────────
vi.mock("@/features/chat-page/chat-services/copilot-runtime/runtime-selection", () => ({
  resolveAgentRuntimeForCurrentUser: vi.fn(async () => "copilot"),
}));
vi.mock("@/features/chat-page/chat-services/copilot-runtime/runtime-flag", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/chat-page/chat-services/copilot-runtime/runtime-flag")>()),
  copilotProviderFor: vi.fn(() => "azure"),
  copilotServesModel: vi.fn(() => true),
}));
const mockRunCopilotChatTurn = vi.fn(async (_args: unknown) => new Response("ok"));
vi.mock("@/features/chat-page/chat-services/copilot-runtime/chat-turn", () => ({
  runCopilotChatTurn: (args: unknown) => mockRunCopilotChatTurn(args),
}));

import { markText } from "@/features/common/provenance/text-provenance-marker";
import { POST } from "../route";

// ── Fixtures ──────────────────────────────────────────────────────────────────
const CTX = {
  thread: {
    id: "t1",
    selectedModel: "gpt-6.2-sol",
    personaMessage: "",
    defaultTools: undefined,
    codeInterpreterContainerId: undefined,
  },
  user: { id: "user-hash", name: "Test User", email: "test@example.com", isAdmin: false },
  history: [{ id: "u1", role: "user", parts: [{ type: "text", text: "hello" }] }],
  modelHistory: [{ id: "u1", role: "user", parts: [{ type: "text", text: "hello" }] }],
  responsesHistory: [],
  documentHint: undefined,
  documentHintPlacement: "none",
  threadDocumentIds: [],
  personaDocumentIds: [],
  subAgentIds: undefined,
  defaultTools: undefined,
  extensions: [],
  attachedFiles: [],
};
const MODEL_RESULT = {
  modelConfig: {
    id: "gpt-6.2-sol",
    provider: "azure",
    supportsReasoning: false,
    supportsResponsesAPI: true,
    pricing: undefined,
  },
  fallbackInfo: { fellBack: false },
  effectiveReasoningEffort: undefined,
  selectedModel: "gpt-6.2-sol",
};

function makeRequest(contentObj: object, imageFields: string[] = []) {
  const fd = new FormData();
  fd.set("content", JSON.stringify(contentObj));
  for (const img of imageFields) fd.append("image-base64", img);
  const headers = new Map<string, string>([
    ["origin", "http://localhost:3000"],
    ["content-length", "1024"],
  ]);
  return {
    url: "http://localhost:3000/api/chat",
    headers: { get: (k: string) => headers.get(k.toLowerCase()) ?? null },
    formData: vi.fn().mockResolvedValue(fd),
    signal: new AbortController().signal,
  } as unknown as Request;
}

describe("/api/chat route, Copilot path: AI provenance marker", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoadThreadContext.mockResolvedValue({ ...CTX, thread: { ...CTX.thread, personaMessage: "Be terse." } });
    mockResolveModelAndLimits.mockResolvedValue(MODEL_RESULT);
    mockBuildToolset.mockResolvedValue({});
    mockFindAllExtensions.mockResolvedValue([]);
    mockResolveProvider.mockReturnValue({ model: {}, builtInTools: {}, providerOptions: {} });
  });

  it("the system message is byte-identical on two turns of one thread, the second with a pasted marked answer", async () => {
    const first = await POST(makeRequest({ message: "What does the manual say about the seal?", id: "t1" }));
    const pasted = markText("The seal must be changed every six months.");
    const second = await POST(makeRequest({ message: `Is this right? ${pasted}`, id: "t1" }));
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(mockRunCopilotChatTurn).toHaveBeenCalledTimes(2);
    const [a, b] = mockRunCopilotChatTurn.mock.calls.map(
      (c) => c[0] as { systemMessage: string; payload: { message: string } },
    );
    expect(a.systemMessage.length).toBeGreaterThan(0);
    expect(b.systemMessage).toBe(a.systemMessage);
    expect(b.systemMessage).toContain("Be terse.");
    expect(/[\u2060\u200B\u200C]/.test(b.systemMessage)).toBe(false);
    // The turn gets the user's raw text; chat-turn.ts strips it for the model.
    expect(b.payload.message).toBe(`Is this right? ${pasted}`);
  });
});
