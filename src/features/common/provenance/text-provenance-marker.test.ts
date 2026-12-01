import { describe, expect, it } from "vitest";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import {
  PROVENANCE_MARKER,
  PROVENANCE_SUFFIX,
  hasProvenanceMarker,
  markText,
  readProvenanceMarker,
  stripProvenanceMarkers,
} from "./text-provenance-marker";

const M = PROVENANCE_MARKER;
/** What markText adds to the end of a block. */
const S = PROVENANCE_SUFFIX;

/** Every marker code point. None of them may appear in code. */
const MARKER_CHARS = /[\u2060\u200B\u200C]/;

function count(text: string): number {
  return text.split(M).length - 1;
}

/** Long enough to get a marker (at least 3 words and 20 characters). */
const P1 = "The first paragraph has enough words.";
const P2 = "The second paragraph also has enough words.";

describe("PROVENANCE_MARKER format", () => {
  it("PROV-1: is 22 code points: U+2060, 20 payload bits in U+200B/U+200C, U+2060", () => {
    expect([...M]).toHaveLength(22);
    expect(M.startsWith("\u2060")).toBe(true);
    expect(M.endsWith("\u2060")).toBe(true);
    expect(/^\u2060[\u200B\u200C]{20}\u2060$/.test(M)).toBe(true);
    expect(S).toBe(` ${M}`);
  });

  it("PROV-2: has no tag characters and no bidi controls", () => {
    for (const ch of M) {
      const cp = ch.codePointAt(0)!;
      expect(cp >= 0xe0000 && cp <= 0xe007f).toBe(false);
      expect([0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]).not.toContain(cp);
    }
  });

  it("PROV-3: payload decodes to the text AI and version 1", () => {
    expect(readProvenanceMarker(`Hello${S}`)).toEqual({ text: "AI", version: 1 });
    expect(readProvenanceMarker("Hello")).toBeNull();
  });
});

describe("hasProvenanceMarker / stripProvenanceMarkers", () => {
  it("PROV-4: round trip: strip(mark(x)) === x", () => {
    const x = `# A heading with enough words\n\n${P1}\n\n- ${P2}\n- one\n`;
    const marked = markText(x);
    expect(hasProvenanceMarker(marked)).toBe(true);
    expect(stripProvenanceMarkers(marked)).toBe(x);
    expect(hasProvenanceMarker(x)).toBe(false);
  });

  it("PROV-5: strip keeps lone zero-width characters that are not a marker", () => {
    const text = "a\u200Bb\u2060c\u200Cd";
    expect(hasProvenanceMarker(text)).toBe(false);
    expect(stripProvenanceMarkers(text)).toBe(text);
  });

  it("PROV-6: strip removes every marker with the one space before it", () => {
    expect(stripProvenanceMarkers(`a${S}${S} b${M}`)).toBe("a b");
  });

  it("PROV-7: hasProvenanceMarker gives the same result on repeated calls", () => {
    const marked = `x${S}`;
    expect(hasProvenanceMarker(marked)).toBe(true);
    expect(hasProvenanceMarker(marked)).toBe(true);
  });
});

describe("markText", () => {
  it("PROV-8: idempotent: markText(markText(x)) === markText(x)", () => {
    const x = `${P1}\n\n## A heading with enough words\n\n> ${P2}\n\n| a | b |\n| - | - |\n| 1 | 2 |\n`;
    const once = markText(x);
    expect(markText(once)).toBe(once);
  });

  it("PROV-9: a space and one marker at the end of each long paragraph and heading", () => {
    const out = markText(`# A heading with enough words\n\n${P1}\n\n${P2}`);
    expect(out).toBe(`# A heading with enough words${S}\n\n${P1}${S}\n\n${P2}${S}`);
  });

  it("PROV-10: setext heading and ATX closing sequence keep their syntax", () => {
    expect(markText("A heading with enough words\n=====\n")).toBe(`A heading with enough words${S}\n=====\n`);
    expect(markText("## A heading with enough words ##\n")).toBe(`## A heading with enough words${S} ##\n`);
  });

  it("PROV-11: list item paragraphs and block quote paragraphs", () => {
    expect(markText(`- ${P1}\n- ${P2}\n`)).toBe(`- ${P1}${S}\n- ${P2}${S}\n`);
    expect(markText(`1. ${P1}\n2. ${P2}\n`)).toBe(`1. ${P1}${S}\n2. ${P2}${S}\n`);
    expect(markText(`> quoted text that\n> has enough words\n`)).toBe(`> quoted text that\n> has enough words${S}\n`);
  });

  it("PROV-12: tables get no marker (copy and download read the cells)", () => {
    const table = "| name | value |\n| - | - |\n| a long cell with many words in it | 42 |\n";
    expect(markText(table)).toBe(table);
    expect(markText(`${P1}\n\n${table}`)).toBe(`${P1}${S}\n\n${table}`);
  });

  it("PROV-13: fenced code block (```) gets no marker", () => {
    const code = "const a = 1;\n\nconst b = 2;";
    const out = markText(`${P1}\n\n\`\`\`ts\n${code}\n\`\`\`\n\n${P2}`);
    expect(out).toBe(`${P1}${S}\n\n\`\`\`ts\n${code}\n\`\`\`\n\n${P2}${S}`);
  });

  it("PROV-14: tilde fence (~~~) gets no marker", () => {
    const out = markText(`${P1}\n\n~~~\nplain\n\ntext\n~~~\n`);
    expect(out).toBe(`${P1}${S}\n\n~~~\nplain\n\ntext\n~~~\n`);
  });

  it("PROV-15: fence inside a list item gets no marker", () => {
    const md = `- ${P1}\n\n  \`\`\`bash\n  npm ci\n\n  npm test\n  \`\`\`\n- ${P2}\n`;
    expect(markText(md)).toBe(`- ${P1}${S}\n\n  \`\`\`bash\n  npm ci\n\n  npm test\n  \`\`\`\n- ${P2}${S}\n`);
  });

  it("PROV-16: indented code block gets no marker", () => {
    const out = markText(`${P1}\n\n    code line one\n\n    code line two\n\n${P2}\n`);
    expect(out).toBe(`${P1}${S}\n\n    code line one\n\n    code line two\n\n${P2}${S}\n`);
  });

  it("PROV-17: inline code at the end of a paragraph: marker after the closing backtick", () => {
    expect(markText("Run the tests with `npm test`")).toBe(`Run the tests with \`npm test\`${S}`);
    // A paragraph of only inline code gets no marker (it can render as a code block).
    expect(markText("`npm test -- --watch=false --reporter=verbose`")).toBe("`npm test -- --watch=false --reporter=verbose`");
  });

  it("PROV-18: short blocks stay clean: numbers, ids, host names, one-word items", () => {
    for (const short of ["42", "srv-01.example.com", "Yes.", "- one\n- two\n", "Done, thanks.", "# Summary"]) {
      expect(markText(short)).toBe(short);
    }
  });

  it("PROV-19: code block still open while streaming gets no marker", () => {
    const md = `${P1}\n\n\`\`\`python\nprint('a')\n\nprint('b')`;
    expect(markText(md)).toBe(`${P1}${S}\n\n\`\`\`python\nprint('a')\n\nprint('b')`);
  });

  it("PROV-20: links and bare URLs, also with punctuation after them, keep their URL", () => {
    expect(markText("See the docs at [docs](https://example.com/a)")).toBe(`See the docs at [docs](https://example.com/a)${S}`);
    expect(markText("See the docs at <https://example.com/a>")).toBe(`See the docs at <https://example.com/a>${S}`);
    expect(markText("See the docs at https://example.com/b.")).toBe(`See the docs at https://example.com/b.${S}`);
    expect(markText("See the docs (https://example.com/b)")).toBe(`See the docs (https://example.com/b)${S}`);
    expect(markText("Open the site at www.example.com!")).toBe(`Open the site at www.example.com!${S}`);
  });

  it("PROV-21: html blocks and image-only paragraphs get no marker", () => {
    expect(markText("<div>\nraw html with many words\n</div>\n")).toBe("<div>\nraw html with many words\n</div>\n");
    expect(markText("![chart of the monthly values](/api/images?x=1)")).toBe("![chart of the monthly values](/api/images?x=1)");
  });

  it("PROV-22: a block with a $$ line (display math) gets no marker", () => {
    expect(markText("$$\nx^2 + y^2 = z^2 for all the values\n$$")).toBe("$$\nx^2 + y^2 = z^2 for all the values\n$$");
    expect(markText("The formula is this one:\n$$\nx^2 + y^2\n$$")).toBe("The formula is this one:\n$$\nx^2 + y^2\n$$");
  });

  it("PROV-23: empty and whitespace-only text stays as it is", () => {
    expect(markText("")).toBe("");
    expect(markText("  \n")).toBe("  \n");
  });

  it("PROV-24: CRLF line ends stay as they are", () => {
    expect(markText(`${P1}\r\n\r\n${P2}\r\n`)).toBe(`${P1}${S}\r\n\r\n${P2}${S}\r\n`);
  });

  it("PROV-25: a marker inside code of the input is removed, not kept", () => {
    expect(markText(`\`\`\`\ncode${M}\n\`\`\``)).toBe("```\ncode\n```");
  });

  it("PROV-26: one marker per long prose block", () => {
    const md = `# A heading with enough words\n\n${P1}\n\n- ${P1}\n- ${P2}\n\n> ${P2}\n`;
    expect(count(markText(md))).toBe(5);
  });

  it("PROV-27: emphasis at the end of a block still closes", () => {
    expect(markText("This step is **really important.**")).toBe(`This step is **really important.**${S}`);
    expect(markText("1. **Step one of the setup.**")).toBe(`1. **Step one of the setup.**${S}`);
  });

  it("PROV-28: a text over 200 KB is returned unchanged", () => {
    const big = `${P1}\n\n`.repeat(6000);
    expect(big.length).toBeGreaterThan(200 * 1024);
    expect(markText(big)).toBe(big);
  });

  it("PROV-29: 100 KB of mixed markdown costs at most about one markdown parse (no work per block on top)", () => {
    // The markdown parser (linear) takes most of the time. markText must add
    // only a small linear pass. Compare with a bare parse of the same text in
    // the same worker, so the test does not depend on the machine load.
    const unit = `${P1}\n\n- ${P2}\n- item\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n\`\`\`\ncode\n\`\`\`\n\n`;
    const big = unit.repeat(Math.ceil((100 * 1024) / unit.length));
    const best = (fn: () => void) => {
      let min = Infinity;
      for (let i = 0; i < 2; i++) {
        const t0 = performance.now();
        fn();
        min = Math.min(min, performance.now() - t0);
      }
      return min;
    };
    const msParse = best(() => parse(big));
    const msMark = best(() => markText(big));
    // Three parses' worth is the bound: the old version (a string copy per
    // block) was many times slower than one parse.
    expect(msMark / Math.max(msParse, 1)).toBeLessThan(3);
    expect(stripProvenanceMarkers(markText(big))).toBe(big);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Property test: the marker never changes the markdown structure.
// ---------------------------------------------------------------------------

type Node = { type: string; value?: string; children?: Node[]; [key: string]: unknown };

function parse(markdown: string): Node {
  return fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }) as unknown as Node;
}

/** The tree without positions; marker text removed; empty text nodes dropped. */
function normalize(node: Node): Node {
  const out: Node = { type: node.type };
  for (const [key, value] of Object.entries(node)) {
    if (key === "position" || key === "children" || key === "type") continue;
    out[key] = key === "value" && typeof value === "string" ? stripProvenanceMarkers(value) : value;
  }
  if (node.children) {
    out.children = node.children
      .map(normalize)
      .filter((c) => !(c.type === "text" && c.value === ""));
  }
  return out;
}

const CORPUS = [
  "This is the key point you need: **important.**",
  "The old value is now gone: ~~old value.~~",
  "Here is a word in _italic text at the end_",
  "# Install the tool on your machine\n\nRun the installer and follow the steps.",
  "1. **Step one of the process.**\n2. Open the settings page and set the value.\n3. Save the file and close the editor.",
  "See the docs at https://example.com/b.\n\nOr look here (https://example.com/b) for more.",
  "Go to www.example.com! It has all the details.",
  "Write to someone@example.com for help with the setup.",
  "Read [the manual](https://example.com/manual \"title\") before you start.",
  "| Name | Total |\n| - | - |\n| **Total:** | 42 |\n| Item with a long name | 1,234.50 |",
  "Use this code:\n\n```python\nprint('hello world')\n```\n\nThen run `python main.py` in the folder.",
  "The formula is this one:\n\n$$\nE = mc^2\n$$\n\nwhere c is the speed of light.",
  "- Top level item with words\n  - Nested item with more words\n    - Third level item with words\n- Second top level item here",
  "> A quote that has a few words\n> and a second line with **bold text.**",
  "Line one ends with a hard break  \nand line two has more words.",
  "Footnote reference in the text.[^1]\n\n[^1]: The footnote text has words.",
  "- [ ] Task item that is still open\n- [x] Task item that is done now",
  "Setext heading with enough words\n---------------------------------\n\nBody text of the section is here.",
];

describe("markText property: structure stays the same", () => {
  it.each(CORPUS.map((x, i) => [i, x] as const))("PROV-P%i: parse(strip(mark(x))) == parse(x) and parse(mark(x)) has the same structure", (_i, x) => {
    const marked = markText(x);
    expect(normalize(parse(stripProvenanceMarkers(marked)))).toEqual(normalize(parse(x)));
    expect(normalize(parse(marked))).toEqual(normalize(parse(x)));
    // The trees hold no marker in code, inline code or link URLs.
    const walk = (n: Node) => {
      if (n.type === "code" || n.type === "inlineCode") expect(MARKER_CHARS.test(String(n.value))).toBe(false);
      if (n.type === "link") expect(MARKER_CHARS.test(String(n.url))).toBe(false);
      n.children?.forEach(walk);
    };
    walk(parse(marked));
  });

  it("PROV-P-all: the corpus as a whole gets markers", () => {
    expect(count(markText(CORPUS.join("\n\n")))).toBeGreaterThan(10);
  });
});
