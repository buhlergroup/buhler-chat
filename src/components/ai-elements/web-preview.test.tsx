import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import { WebPreview, WebPreviewBody, safePreviewUrl } from "./web-preview";

describe("web preview loads http(s) URLs only", () => {
  it("keeps absolute http and https URLs", () => {
    expect(safePreviewUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(safePreviewUrl(" http://example.com ")).toBe("http://example.com/");
  });

  it.each([
    "javascript:alert(1)",
    " JavaScript:alert(document.cookie)",
    "data:text/html,<script>alert(1)</script>",
    "blob:https://example.com/x",
    "vbscript:msgbox(1)",
    "/relative/path",
    "not a url",
    "",
    undefined,
  ])("refuses %s", (value) => {
    expect(safePreviewUrl(value)).toBeUndefined();
  });

  it("renders no src on the frame for a script URL", () => {
    const { container } = render(
      <WebPreview defaultUrl="javascript:alert(1)">
        <WebPreviewBody />
      </WebPreview>
    );
    expect(container.querySelector("iframe")?.hasAttribute("src")).toBe(false);
  });

  it("renders the src on the frame for an https URL", () => {
    const { container } = render(
      <WebPreview defaultUrl="https://example.com/">
        <WebPreviewBody />
      </WebPreview>
    );
    expect(container.querySelector("iframe")?.getAttribute("src")).toBe("https://example.com/");
  });
});
