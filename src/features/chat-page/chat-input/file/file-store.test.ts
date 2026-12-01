import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockShowError, mockAddImage, mockGetActiveChatStore } = vi.hoisted(() => ({
  mockShowError: vi.fn(),
  mockAddImage: vi.fn(),
  mockGetActiveChatStore: vi.fn(),
}));

vi.mock("@/features/globals/global-message-store", () => ({
  showError: mockShowError,
  showSuccess: vi.fn(),
}));

vi.mock("@/features/ui/chat/chat-input-area/input-image-store", () => ({
  InputImageStore: { AddImage: mockAddImage },
}));

vi.mock("../../active-chat-store", () => ({
  getActiveChatStore: mockGetActiveChatStore,
}));

vi.mock("../../chat-services/chat-document-service", () => ({
  UploadChatDocument: vi.fn(),
}));

const { mockWorkspaceUpload } = vi.hoisted(() => ({ mockWorkspaceUpload: vi.fn() }));
vi.mock("../../chat-services/copilot-runtime/workspace-upload-actions", () => ({
  UploadFileToAgentWorkspace: mockWorkspaceUpload,
}));

import { fileStore } from "./file-store";

function selectModel(selectedModel: string) {
  mockGetActiveChatStore.mockReturnValue({
    getState: () => ({ selectedModel, codeInterpreterEnabled: false, attachedFiles: [] }),
  });
}

async function attachImage() {
  const fd = new FormData();
  fd.append("file", new File([new Uint8Array([137, 80, 78, 71])], "photo.png", { type: "image/png" }));
  await fileStore.onFileChange({ formData: fd, chatThreadId: "thread-1" });
}

describe("chat-page.unit.file-store.image-input — images need a model with vision", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockWorkspaceUpload.mockResolvedValue({ status: "OK", response: { handled: false } });
  });

  it("refuses an image for a text-only model (DeepSeek V4 Pro) and names the model", async () => {
    selectModel("DeepSeek-V4-Pro");

    await attachImage();

    expect(mockShowError).toHaveBeenCalledWith(expect.stringContaining("DeepSeek V4 Pro"));
    // Refused before anything is stored in the chat workspace.
    expect(mockWorkspaceUpload).not.toHaveBeenCalled();
    expect(fileStore.loading).toBe("idle");
    // FileReader is async; give it a turn to prove nothing was added.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockAddImage).not.toHaveBeenCalled();
  });

  it("attaches an image for a model with vision", async () => {
    selectModel("gpt-6-luna");

    await attachImage();

    await vi.waitFor(() => expect(mockAddImage).toHaveBeenCalledTimes(1));
    expect(mockAddImage.mock.calls[0][0]).toMatch(/^data:image\/png;base64,/);
    expect(mockShowError).not.toHaveBeenCalled();
  });
});
