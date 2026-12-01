import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import { Response } from "./response";
import { RichResponse } from "./rich-response";
import { remarkProvenanceMarker } from "./remark-provenance-marker";
import { PROVENANCE_MARKER } from "@/features/common/provenance/text-provenance-marker";

const M = PROVENANCE_MARKER;
/** Any marker code point. */
const MARKER_CHARS = /[\u2060\u200B\u200C]/;

function count(text: string | null | undefined): number {
  return (text ?? "").split(M).length - 1;
}

/** Every code element in the DOM: no marker character may be inside. */
function expectCleanCode(root: HTMLElement) {
  const codes = root.querySelectorAll("code, pre");
  for (const el of Array.from(codes)) {
    expect(MARKER_CHARS.test(el.textContent ?? ""), `marker inside <${el.tagName.toLowerCase()}>`).toBe(false);
  }
}

function tree(markdown: string) {
  return fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }) as never;
}

describe("remarkProvenanceMarker (mdast)", () => {
  it("PROVR-1: idempotent: a second run adds no second marker", () => {
    const t = tree("Hello [link](https://example.com)\n\n| a |\n| - |\n| `x` |\n");
    const run = remarkProvenanceMarker();
    run(t);
    const once = JSON.stringify(t);
    run(t);
    expect(JSON.stringify(t)).toBe(once);
    expect(count(once)).toBe(2); // the paragraph and the header cell "a"; the code-only cell gets none
  });

  it("PROVR-2: the marker goes after a link, never into its URL or its text", () => {
    const t = tree("See [docs](https://example.com/a)") as unknown as {
      children: Array<{ children: Array<{ type: string; url?: string; value?: string; children?: unknown[] }> }>;
    };
    remarkProvenanceMarker()(t as never);
    const para = t.children[0].children;
    expect(para.map((n) => n.type)).toEqual(["text", "link", "text"]);
    expect(para[1].url).toBe("https://example.com/a");
    expect(JSON.stringify(para[1])).not.toMatch(MARKER_CHARS);
    expect(para[2].value).toBe(M);
  });
});

describe("Response with provenanceMarker", () => {
  it("PROVR-3: no marker when the prop is off (user messages, feature off)", () => {
    const { container } = render(<Response>{"Hello world."}</Response>);
    expect(count(container.textContent)).toBe(0);
  });

  it("PROVR-4: paragraphs, headings, list items, block quotes and table cells get one marker each", () => {
    const md = [
      "# Title",
      "",
      "First paragraph.",
      "",
      "- item one",
      "- item two",
      "",
      "> quoted text",
      "",
      "| a | b |",
      "| - | - |",
      "| 1 | 2 |",
    ].join("\n");
    const { container } = render(<Response provenanceMarker>{md}</Response>);
    expect(container.querySelector("h1")!.textContent!.endsWith(M)).toBe(true);
    for (const p of Array.from(container.querySelectorAll("p"))) expect(count(p.textContent)).toBe(1);
    for (const li of Array.from(container.querySelectorAll("li"))) expect(count(li.textContent)).toBe(1);
    expect(count(container.querySelector("blockquote")!.textContent)).toBe(1);
    const cells = Array.from(container.querySelectorAll("th, td"));
    expect(cells).toHaveLength(4);
    for (const cell of cells) expect(count(cell.textContent)).toBe(1);
    // 1 heading + 1 paragraph + 2 list items + 1 quote + 4 cells
    expect(count(container.textContent)).toBe(9);
  });

  it("PROVR-5: fenced (```), tilde (~~~) and indented code blocks get no marker", async () => {
    const md = [
      "Intro.",
      "",
      "```js",
      "const a = 1;",
      "```",
      "",
      "~~~",
      "plain tilde",
      "~~~",
      "",
      "    indented code",
      "",
      "Outro.",
    ].join("\n");
    const { container } = render(<Response provenanceMarker>{md}</Response>);
    // Streamdown loads its code block component lazily.
    await vi.waitFor(() => {
      expect(container.textContent).toContain("const a = 1;");
      expect(container.textContent).toContain("plain tilde");
    });
    expectCleanCode(container);
    expect(container.textContent).toContain("indented code");
    expect(count(container.textContent)).toBe(2);
  });

  it("PROVR-6: a fence inside a list item gets no marker", async () => {
    const md = "- step one\n\n  ```bash\n  npm ci\n  ```\n- step two\n";
    const { container } = render(<Response provenanceMarker>{md}</Response>);
    await vi.waitFor(() => expect(container.textContent).toContain("npm ci"));
    expectCleanCode(container);
    expect(count(container.textContent)).toBe(2);
  });

  it("PROVR-7: inline code and a table cell with inline code: marker outside <code>", () => {
    const md = "Run `npm test` now.\n\n| cmd | note |\n| - | - |\n| `ls -la` | list |\n";
    const { container } = render(<Response provenanceMarker>{md}</Response>);
    expectCleanCode(container);
    expect(container.querySelectorAll("code").length).toBeGreaterThanOrEqual(2);
    expect(count(container.querySelector("p")!.textContent)).toBe(1);
  });

  it("PROVR-8: streaming: an open code block gets no marker; each chunk keeps one marker per block", async () => {
    const chunks = [
      "Here is",
      "Here is the code:\n\n```python\nprint('a')",
      "Here is the code:\n\n```python\nprint('a')\nprint('b')",
      "Here is the code:\n\n```python\nprint('a')\nprint('b')\n```\n\nDone.",
    ];
    const { container, rerender } = render(<Response provenanceMarker>{chunks[0]}</Response>);
    expect(count(container.textContent)).toBe(1);
    for (const chunk of chunks.slice(1)) {
      rerender(<Response provenanceMarker>{chunk}</Response>);
      await vi.waitFor(() => expect(container.textContent).toContain("print('a')"));
      expectCleanCode(container);
      // Only the prose block before the open code block is marked.
      if (!chunk.endsWith("Done.")) expect(count(container.textContent)).toBe(1);
    }
    expect(count(container.textContent)).toBe(2);
  });

  it("PROVR-9: link URLs carry no marker", () => {
    const { container } = render(<Response provenanceMarker>{"See [docs](https://example.com/a) and https://example.com/b"}</Response>);
    for (const a of Array.from(container.querySelectorAll("a, [data-streamdown='link']"))) {
      expect(MARKER_CHARS.test(a.getAttribute("href") ?? "")).toBe(false);
      expect(MARKER_CHARS.test(a.textContent ?? "")).toBe(false);
    }
    expect(count(container.textContent)).toBe(1);
  });

  it("PROVR-10: an image-only paragraph keeps its layout (no marker, no <p> wrapper)", () => {
    const { container } = render(<Response provenanceMarker>{"![chart](/api/images?t=a&img=b.png)"}</Response>);
    expect(count(container.textContent)).toBe(0);
    expect(container.querySelector("p")).toBeNull();
  });
});

describe("RichResponse code block copy button", () => {
  let writeText: ReturnType<typeof vi.fn>;
  const original = navigator.clipboard;

  beforeEach(() => {
    writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  });
  afterEach(() => {
    Object.defineProperty(navigator, "clipboard", { value: original, configurable: true });
  });

  it("PROVR-11: copies the exact code, without a marker, from a marked answer", async () => {
    const code = "def f(x):\n    return x * 2";
    const content = `Use this:\n\n\`\`\`python\n${code}\n\`\`\`\n\nThat is all.`;
    const { container } = render(<RichResponse content={content} provenanceMarker />);
    // The prose around the block is marked.
    expect(count(container.textContent)).toBe(2);
    expectCleanCode(container);
    const buttons = Array.from(container.querySelectorAll("button"));
    expect(buttons.length).toBeGreaterThan(0);
    fireEvent.click(buttons[0]);
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText).toHaveBeenCalledWith(code);
  });

  it("PROVR-12: Streamdown's own code block copy button (streaming path) copies the exact code", async () => {
    const code = "SELECT 1;\n\nSELECT 2;";
    const content = `Query:\n\n\`\`\`sql\n${code}\n\`\`\``;
    const { container } = render(<RichResponse content={content} streaming provenanceMarker />);
    const button = await vi.waitFor(() => {
      const b = container.querySelector<HTMLButtonElement>('[data-streamdown="code-block-copy-button"]');
      expect(b).not.toBeNull();
      return b!;
    });
    fireEvent.click(button);
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copied = String(writeText.mock.calls[0][0]);
    expect(MARKER_CHARS.test(copied)).toBe(false);
    // Streamdown adds one final newline to the code it copies (its own behaviour).
    expect(copied.replace(/\n$/, "")).toBe(code);
    expect(count(container.textContent)).toBe(1);
  });
});
