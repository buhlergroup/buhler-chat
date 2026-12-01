import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

// The real ChatPage, with what needs a browser session or the network mocked.
const chat = vi.hoisted(() => ({ messages: [] as unknown[], status: "ready" }));
vi.mock("@ai-sdk/react", () => ({
  useChat: vi.fn(() => ({ messages: chat.messages, status: chat.status, sendMessage: vi.fn(), stop: vi.fn(), error: undefined })),
}));
vi.mock("next-auth/react", () => ({ useSession: () => ({ data: null, status: "unauthenticated" }) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/chat/thread1",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/features/common/hooks/useProfilePicture", () => ({ useProfilePicture: () => undefined }));
vi.mock("@/features/chat-page/chat-header/chat-header", () => ({ ChatHeader: () => null }));
vi.mock("@/features/chat-page/chat-services/chat-thread-service", () => ({
  UpdateChatThreadSelectedModel: vi.fn(),
  UpdateChatThreadReasoningEffort: vi.fn(),
  RemoveAttachedFile: vi.fn(),
  SoftDeleteChatDocumentsForCurrentUser: vi.fn(),
}));
vi.mock("@/features/common/navigation-helpers", () => ({ RevalidateCache: vi.fn() }));
vi.mock("@/features/chat-page/chat-services/copilot-runtime/workspace-upload-actions", () => ({
  UploadFileToAgentWorkspace: vi.fn(),
  RemoveWorkspaceFile: vi.fn(),
  ListWorkspaceFiles: vi.fn(),
}));
vi.mock("@/features/chat-page/chat-services/chat-document-service", () => ({ UploadChatDocument: vi.fn() }));
vi.mock("@/features/chat-page/chat-services/models", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/chat-page/chat-services/models")>();
  return {
    ...actual,
    getModelAvailability: vi.fn(() => new Promise(() => undefined)),
  };
});

import { ChatPage } from "./chat-page";
import type { ChatThreadModel } from "./chat-services/models";
import { DEFAULT_MODEL } from "./chat-services/models";
import {
  PROVENANCE_MARKER,
  markText,
  stripProvenanceMarkers,
} from "@/features/common/provenance/text-provenance-marker";

const M = PROVENANCE_MARKER;
const MARKER_CHARS = /[\u2060\u200B\u200C]/;

const thread = {
  id: "thread1",
  name: "t",
  createdAt: new Date(),
  lastMessageAt: new Date(),
  userId: "u1",
  useName: "u1",
  isDeleted: false,
  bookmarked: false,
  personaMessage: "",
  personaMessageTitle: "",
  extension: [],
  type: "CHAT_THREAD",
} as ChatThreadModel;

const pageProps = {
  messages: [],
  chatThread: thread,
  chatDocuments: [],
  extensions: [],
  defaultModel: DEFAULT_MODEL,
};

const ANSWER = "Install the tool with this command:\n\n```bash\nnpm ci\n```\n\nThen run the tests with `npm test`.";

function assistant(id: string, model?: string) {
  return {
    id,
    role: "assistant",
    parts: [{ type: "text", text: ANSWER, state: "done" }],
    ...(model ? { metadata: { model } } : {}),
  };
}

describe("ChatPage: AI provenance marker on copy", () => {
  let writeText: ReturnType<typeof vi.fn>;
  const original = navigator.clipboard;

  beforeEach(() => {
    writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    chat.messages = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "How do I install it?" }] },
      assistant("a1", "grok-4.3"),
      assistant("a2", "gpt-6.2-sol"),
      assistant("a3"),
    ];
  });
  afterEach(() => {
    Object.defineProperty(navigator, "clipboard", { value: original, configurable: true });
    chat.messages = [];
    chat.status = "ready";
  });

  async function copied(index: number): Promise<string> {
    const buttons = screen.getAllByRole("button", { name: "Copy message" });
    fireEvent.click(buttons[index]);
    await vi.waitFor(() => expect(writeText).toHaveBeenCalled());
    return String(writeText.mock.calls.at(-1)![0]);
  }

  it("PROVPAGE-1: copy of an answer from a model without provider watermark: marked outside code", async () => {
    render(<ChatPage {...pageProps} provenance={{ enabled: true, providerWatermarkModels: ["gpt-6.2-sol"] }} />);
    const text = await copied(1);
    expect(text).toBe(markText(ANSWER));
    expect(text).toContain("```bash\nnpm ci\n```");
    expect(text).toContain(`Then run the tests with \`npm test\`. ${M}`);
    expect(stripProvenanceMarkers(text)).toBe(ANSWER);
  });

  it("PROVPAGE-2: copy of an answer from a provider-watermarked model: exact text, no marker", async () => {
    render(<ChatPage {...pageProps} provenance={{ enabled: true, providerWatermarkModels: ["gpt-6.2-sol"] }} />);
    expect(await copied(2)).toBe(ANSWER);
  });

  it("PROVPAGE-3: an answer without a stored model is marked (safe default)", async () => {
    render(<ChatPage {...pageProps} provenance={{ enabled: true, providerWatermarkModels: ["gpt-6.2-sol"] }} />);
    expect(await copied(3)).toBe(markText(ANSWER));
  });

  it("PROVPAGE-4: user messages are copied as they are", async () => {
    render(<ChatPage {...pageProps} provenance={{ enabled: true, providerWatermarkModels: [] }} />);
    expect(await copied(0)).toBe("How do I install it?");
  });

  it("PROVPAGE-5: feature off: every copy is the exact text", async () => {
    render(<ChatPage {...pageProps} provenance={{ enabled: false, providerWatermarkModels: [] }} />);
    expect(await copied(1)).toBe(ANSWER);
    expect(await copied(3)).toBe(ANSWER);
  });

  it("PROVPAGE-6: on screen, the marked answers carry the marker and no code element does", async () => {
    const { container } = render(
      <ChatPage {...pageProps} provenance={{ enabled: true, providerWatermarkModels: ["gpt-6.2-sol"] }} />,
    );
    await vi.waitFor(() => expect(container.textContent).toContain("npm ci"));
    for (const el of Array.from(container.querySelectorAll("code, pre"))) {
      expect(MARKER_CHARS.test(el.textContent ?? "")).toBe(false);
    }
    // a1 and a3: two prose paragraphs each. a2 and the user message: none.
    expect(container.textContent!.split(M).length - 1).toBe(4);
  });

  it("PROVPAGE-7: a streaming answer of a provider-watermarked model (model on the start chunk) is not marked", async () => {
    chat.status = "streaming";
    chat.messages = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "How do I install it?" }] },
      { id: "a1", role: "assistant", parts: [{ type: "text", text: "Install the tool with this command now", state: "streaming" }], metadata: { model: "gpt-6.2-sol" } },
    ];
    const { container } = render(
      <ChatPage {...pageProps} provenance={{ enabled: true, providerWatermarkModels: ["gpt-6.2-sol"] }} />,
    );
    expect(container.textContent).toContain("Install the tool");
    expect(container.textContent!.split(M).length - 1).toBe(0);
    expect(await copied(1)).toBe("Install the tool with this command now");
  });

  it("PROVPAGE-8: a streaming answer of another model is marked on screen and on copy", async () => {
    chat.status = "streaming";
    chat.messages = [
      { id: "a1", role: "assistant", parts: [{ type: "text", text: "Install the tool with this command now", state: "streaming" }], metadata: { model: "grok-4.3" } },
    ];
    const { container } = render(
      <ChatPage {...pageProps} provenance={{ enabled: true, providerWatermarkModels: ["gpt-6.2-sol"] }} />,
    );
    expect(container.textContent!.split(M).length - 1).toBe(1);
    expect(await copied(0)).toBe(markText("Install the tool with this command now"));
  });

  it("PROVPAGE-9: an app text (sentinel row) is not marked", async () => {
    chat.messages = [
      { id: "s1", role: "assistant", parts: [{ type: "text", text: "The generation completed but the result could not be saved.", state: "done" }], metadata: { appMessage: true } },
    ];
    const { container } = render(<ChatPage {...pageProps} provenance={{ enabled: true, providerWatermarkModels: [] }} />);
    expect(container.textContent!.split(M).length - 1).toBe(0);
    expect(await copied(0)).toBe("The generation completed but the result could not be saved.");
  });
});
