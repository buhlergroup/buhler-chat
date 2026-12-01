import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import { Response } from "./response";
import { RichResponse } from "./rich-response";
import { remarkProvenanceMarker } from "./remark-provenance-marker";
import {
  PROVENANCE_MARKER,
  PROVENANCE_SUFFIX,
  markText,
} from "@/features/common/provenance/text-provenance-marker";

const M = PROVENANCE_MARKER;
/** Any marker code point. */
const MARKER_CHARS = /[\u2060\u200B\u200C]/;

/** Long enough to get a marker (at least 3 words and 20 characters). */
const P1 = "The first paragraph has enough words.";
const P2 = "The second paragraph also has enough words.";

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
    const t = tree(`${P1} See [link](https://example.com)\n\n| a long header cell |\n| - |\n| \`x\` |\n`);
    const run = remarkProvenanceMarker();
    run(t);
    const once = JSON.stringify(t);
    run(t);
    expect(JSON.stringify(t)).toBe(once);
    expect(count(once)).toBe(1); // the paragraph; tables get none
  });

  it("PROVR-2: a space and the marker go after a link, never into its URL or its text", () => {
    const t = tree("See the docs at [docs](https://example.com/a)") as unknown as {
      children: Array<{ children: Array<{ type: string; url?: string; value?: string; children?: unknown[] }> }>;
    };
    remarkProvenanceMarker()(t as never);
    const para = t.children[0].children;
    expect(para.map((n) => n.type)).toEqual(["text", "link", "text"]);
    expect(para[1].url).toBe("https://example.com/a");
    expect(JSON.stringify(para[1])).not.toMatch(MARKER_CHARS);
    expect(para[2].value).toBe(PROVENANCE_SUFFIX);
  });
});

describe("Response with provenanceMarker", () => {
  it("PROVR-3: no marker when the prop is off (user messages, feature off)", () => {
    const { container } = render(<Response>{P1}</Response>);
    expect(count(container.textContent)).toBe(0);
  });

  it("PROVR-4: paragraphs, headings, list items and block quotes get one marker each; tables and short blocks none", () => {
    const md = [
      "# A heading with enough words",
      "",
      P1,
      "",
      `- ${P1}`,
      `- ${P2}`,
      "- one",
      "",
      `> ${P2}`,
      "",
      "| name | value |",
      "| - | - |",
      "| a long cell with many words in it | 42 |",
      "",
      "42",
    ].join("\n");
    const { container } = render(<Response provenanceMarker>{md}</Response>);
    expect(container.querySelector("h1")!.textContent!.endsWith(M)).toBe(true);
    const items = Array.from(container.querySelectorAll("li")).map((li) => count(li.textContent));
    expect(items).toEqual([1, 1, 0]);
    expect(count(container.querySelector("blockquote")!.textContent)).toBe(1);
    for (const cell of Array.from(container.querySelectorAll("th, td"))) expect(count(cell.textContent)).toBe(0);
    // 1 heading + 1 paragraph + 2 list items + 1 quote
    expect(count(container.textContent)).toBe(5);
  });

  it("PROVR-5: fenced (```), tilde (~~~) and indented code blocks get no marker", async () => {
    const md = [P1, "", "```js", "const a = 1;", "```", "", "~~~", "plain tilde", "~~~", "", "    indented code", "", P2].join("\n");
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
    const md = `- ${P1}\n\n  \`\`\`bash\n  npm ci\n  \`\`\`\n- ${P2}\n`;
    const { container } = render(<Response provenanceMarker>{md}</Response>);
    await vi.waitFor(() => expect(container.textContent).toContain("npm ci"));
    expectCleanCode(container);
    expect(count(container.textContent)).toBe(2);
  });

  it("PROVR-7: inline code and a table cell with inline code: no marker in <code>", () => {
    const md = "Run the tests with `npm test` now.\n\n| cmd | note |\n| - | - |\n| `ls -la` | list |\n";
    const { container } = render(<Response provenanceMarker>{md}</Response>);
    expectCleanCode(container);
    expect(container.querySelectorAll("code").length).toBeGreaterThanOrEqual(2);
    expect(count(container.querySelector("p")!.textContent)).toBe(1);
  });

  it("PROVR-8: streaming: an open code block gets no marker; each chunk keeps one marker per block", async () => {
    const chunks = [
      "Here is the code you",
      "Here is the code you need:\n\n```python\nprint('a')",
      "Here is the code you need:\n\n```python\nprint('a')\nprint('b')",
      `Here is the code you need:\n\n\`\`\`python\nprint('a')\nprint('b')\n\`\`\`\n\n${P2}`,
    ];
    const { container, rerender } = render(<Response provenanceMarker>{chunks[0]}</Response>);
    expect(count(container.textContent)).toBe(1);
    for (const chunk of chunks.slice(1)) {
      rerender(<Response provenanceMarker>{chunk}</Response>);
      await vi.waitFor(() => expect(container.textContent).toContain("print('a')"));
      expectCleanCode(container);
      if (!chunk.endsWith(P2)) expect(count(container.textContent)).toBe(1);
    }
    expect(count(container.textContent)).toBe(2);
  });

  it("PROVR-9: link URLs carry no marker, also with punctuation after a bare URL", () => {
    const { container } = render(
      <Response provenanceMarker>{"See [docs](https://example.com/a) and https://example.com/b."}</Response>,
    );
    const links = Array.from(container.querySelectorAll("a, [data-streamdown='link']"));
    expect(links.length).toBeGreaterThanOrEqual(2);
    for (const a of links) {
      expect(MARKER_CHARS.test(a.getAttribute("href") ?? "")).toBe(false);
      expect(MARKER_CHARS.test(a.textContent ?? "")).toBe(false);
    }
    // The marker is after the final "." with one space before it.
    expect(container.querySelector("p")!.textContent!.endsWith(`b.${PROVENANCE_SUFFIX}`)).toBe(true);
    // The copied markdown keeps the URL whole when it is rendered again.
    const copied = markText("See the docs at https://example.com/b.");
    const again = render(<Response>{copied}</Response>);
    const hrefs = Array.from(again.container.querySelectorAll("a, [data-streamdown='link']")).map(
      (a) => a.getAttribute("href") ?? a.textContent,
    );
    expect(hrefs.some((h) => h === "https://example.com/b")).toBe(true);
    for (const h of hrefs) expect(MARKER_CHARS.test(h ?? "")).toBe(false);
  });

  it("PROVR-15: a block with a $$ line (display math) gets no marker", () => {
    const { container } = render(<Response provenanceMarker>{"The formula is this one:\n$$\nx^2 + y^2 = z^2\n$$"}</Response>);
    expect(container.textContent).toContain("x^2");
    expect(count(container.textContent)).toBe(0);
  });

  it("PROVR-10: an image-only paragraph keeps its layout (no marker, no <p> wrapper)", () => {
    const { container } = render(<Response provenanceMarker>{"![chart of the monthly values](/api/images?t=a&img=b.png)"}</Response>);
    expect(count(container.textContent)).toBe(0);
    expect(container.querySelector("p")).toBeNull();
  });

  it("PROVR-11: emphasis at the end of a block still renders as emphasis", () => {
    const { container } = render(<Response provenanceMarker>{"This step is **really important.**"}</Response>);
    expect(container.querySelector("strong, [data-streamdown='strong']")?.textContent).toBe("really important.");
    expect(container.textContent).not.toContain("**");
    expect(count(container.textContent)).toBe(1);
  });

  it("PROVR-12: table copy and download read the cells: no marker in any cell", () => {
    const md = `${P1}\n\n| Name | Total |\n| - | - |\n| **Total:** | 1234.50 |\n| A long item name with words | 42 |\n`;
    const { container } = render(<Response provenanceMarker>{md}</Response>);
    // Streamdown's table controls (copy as CSV / TSV / Markdown / HTML,
    // download) build their output from these cells (textContent of
    // `thead th` and `tbody td`) or from the table's outerHTML.
    const table = container.querySelector("table")!;
    expect(table).not.toBeNull();
    const cells = Array.from(table.querySelectorAll("thead th, tbody td")).map((c) => c.textContent ?? "");
    expect(cells).toEqual(["Name", "Total", "Total:", "1234.50", "A long item name with words", "42"]);
    expect(MARKER_CHARS.test(table.outerHTML)).toBe(false);
    expect(count(container.textContent)).toBe(1);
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

  it("PROVR-13: copies the exact code, without a marker, from a marked answer", async () => {
    const code = "def f(x):\n    return x * 2";
    const content = `Use this function in your code:\n\n\`\`\`python\n${code}\n\`\`\`\n\n${P2}`;
    const { container } = render(<RichResponse content={content} provenanceMarker />);
    expect(count(container.textContent)).toBe(2);
    expectCleanCode(container);
    const buttons = Array.from(container.querySelectorAll("button"));
    expect(buttons.length).toBeGreaterThan(0);
    fireEvent.click(buttons[0]);
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText).toHaveBeenCalledWith(code);
  });

  it("PROVR-14: Streamdown's own code block copy button (streaming path) copies the exact code", async () => {
    const code = "SELECT 1;\n\nSELECT 2;";
    const content = `Run this query on the database:\n\n\`\`\`sql\n${code}\n\`\`\``;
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
