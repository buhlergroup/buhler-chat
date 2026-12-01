import { describe, expect, it } from "vitest";
import {
  PROVENANCE_MARKER,
  hasProvenanceMarker,
  markText,
  readProvenanceMarker,
  stripProvenanceMarkers,
} from "./text-provenance-marker";

const M = PROVENANCE_MARKER;

/** Every marker code point. None of them may appear in code. */
const MARKER_CHARS = /[\u2060\u200B\u200C]/;

function count(text: string): number {
  return text.split(M).length - 1;
}

describe("PROVENANCE_MARKER format", () => {
  it("PROV-1: is 22 code points: U+2060, 20 payload bits in U+200B/U+200C, U+2060", () => {
    expect([...M]).toHaveLength(22);
    expect(M.startsWith("\u2060")).toBe(true);
    expect(M.endsWith("\u2060")).toBe(true);
    expect(/^\u2060[\u200B\u200C]{20}\u2060$/.test(M)).toBe(true);
  });

  it("PROV-2: has no tag characters and no bidi controls", () => {
    for (const ch of M) {
      const cp = ch.codePointAt(0)!;
      expect(cp >= 0xe0000 && cp <= 0xe007f).toBe(false);
      expect([0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]).not.toContain(cp);
    }
  });

  it("PROV-3: payload decodes to the text AI and version 1", () => {
    expect(readProvenanceMarker(`Hello${M}`)).toEqual({ text: "AI", version: 1 });
    expect(readProvenanceMarker("Hello")).toBeNull();
  });
});

describe("hasProvenanceMarker / stripProvenanceMarkers", () => {
  it("PROV-4: round trip: strip(mark(x)) === x for prose", () => {
    const x = "# Title\n\nFirst paragraph.\n\n- one\n- two\n";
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

  it("PROV-6: strip removes every marker, also several in a row", () => {
    expect(stripProvenanceMarkers(`a${M}${M} b${M}`)).toBe("a b");
  });

  it("PROV-7: hasProvenanceMarker gives the same result on repeated calls", () => {
    const marked = `x${M}`;
    expect(hasProvenanceMarker(marked)).toBe(true);
    expect(hasProvenanceMarker(marked)).toBe(true);
  });
});

describe("markText", () => {
  it("PROV-8: idempotent: markText(markText(x)) === markText(x)", () => {
    const x = "Para one.\n\n## Head\n\n> quote\n\n| a | b |\n| - | - |\n| 1 | 2 |\n";
    const once = markText(x);
    expect(markText(once)).toBe(once);
  });

  it("PROV-9: one marker at the end of each paragraph and heading", () => {
    const out = markText("# Title\n\nOne.\n\nTwo.");
    expect(out).toBe(`# Title${M}\n\nOne.${M}\n\nTwo.${M}`);
  });

  it("PROV-10: setext heading and ATX closing sequence keep their syntax", () => {
    expect(markText("Title\n=====\n")).toBe(`Title${M}\n=====\n`);
    expect(markText("## Title ##\n")).toBe(`## Title${M} ##\n`);
  });

  it("PROV-11: list item paragraphs and block quote paragraphs", () => {
    expect(markText("- one\n- two\n")).toBe(`- one${M}\n- two${M}\n`);
    expect(markText("1. one\n2. two\n")).toBe(`1. one${M}\n2. two${M}\n`);
    expect(markText("> quoted\n> text\n")).toBe(`> quoted\n> text${M}\n`);
  });

  it("PROV-12: table cells get a marker; the pipes stay in place", () => {
    const out = markText("| a | b |\n| - | - |\n| 1 | 2 |\n");
    expect(out).toBe(`| a${M} | b${M} |\n| - | - |\n| 1${M} | 2${M} |\n`);
  });

  it("PROV-13: fenced code block (```) gets no marker", () => {
    const code = "const a = 1;\n\nconst b = 2;";
    const out = markText(`Intro.\n\n\`\`\`ts\n${code}\n\`\`\`\n\nOutro.`);
    expect(out).toBe(`Intro.${M}\n\n\`\`\`ts\n${code}\n\`\`\`\n\nOutro.${M}`);
  });

  it("PROV-14: tilde fence (~~~) gets no marker", () => {
    const out = markText("Intro.\n\n~~~\nplain\n\ntext\n~~~\n");
    expect(out).toBe(`Intro.${M}\n\n~~~\nplain\n\ntext\n~~~\n`);
  });

  it("PROV-15: fence inside a list item gets no marker", () => {
    const md = "- step one\n\n  ```bash\n  npm ci\n\n  npm test\n  ```\n- step two\n";
    const out = markText(md);
    expect(out).toBe(`- step one${M}\n\n  \`\`\`bash\n  npm ci\n\n  npm test\n  \`\`\`\n- step two${M}\n`);
  });

  it("PROV-16: indented code block gets no marker", () => {
    const out = markText("Intro.\n\n    code line one\n\n    code line two\n\nOutro.\n");
    expect(out).toBe(`Intro.${M}\n\n    code line one\n\n    code line two\n\nOutro.${M}\n`);
  });

  it("PROV-17: inline code at the end of a paragraph: marker after the closing backtick", () => {
    expect(markText("Run `npm test`")).toBe(`Run \`npm test\`${M}`);
    // A paragraph of only inline code gets no marker (it can render as a code block).
    expect(markText("`npm test`")).toBe("`npm test`");
  });

  it("PROV-18: table cell that holds inline code: marker after the code, never inside", () => {
    const out = markText("| cmd | note |\n| - | - |\n| `ls -la` | list |\n");
    expect(out).toBe(`| cmd${M} | note${M} |\n| - | - |\n| \`ls -la\` | list${M} |\n`);
    for (const m of out.matchAll(/`[^`]*`/g)) expect(MARKER_CHARS.test(m[0])).toBe(false);
  });

  it("PROV-19: code block still open while streaming gets no marker", () => {
    const md = "Here is the code:\n\n```python\nprint('a')\n\nprint('b')";
    const out = markText(md);
    expect(out).toBe(`Here is the code:${M}\n\n\`\`\`python\nprint('a')\n\nprint('b')`);
  });

  it("PROV-20: link URLs stay clean; marker goes after the link", () => {
    expect(markText("See [docs](https://example.com/a)")).toBe(`See [docs](https://example.com/a)${M}`);
    expect(markText("See <https://example.com/a>")).toBe(`See <https://example.com/a>${M}`);
    // A bare URL ends at whitespace only, so a space goes before the marker.
    expect(markText("See https://example.com/a")).toBe(`See https://example.com/a ${M}`);
  });

  it("PROV-21: html blocks and image-only paragraphs get no marker", () => {
    expect(markText("<div>\nraw\n</div>\n")).toBe("<div>\nraw\n</div>\n");
    expect(markText("![chart](/api/images?x=1)")).toBe("![chart](/api/images?x=1)");
  });

  it("PROV-22: display math paragraph gets no marker", () => {
    expect(markText("$$\nx^2\n$$")).toBe("$$\nx^2\n$$");
  });

  it("PROV-23: empty and whitespace-only text stays as it is", () => {
    expect(markText("")).toBe("");
    expect(markText("  \n")).toBe("  \n");
  });

  it("PROV-24: CRLF line ends stay as they are", () => {
    expect(markText("One.\r\n\r\nTwo.\r\n")).toBe(`One.${M}\r\n\r\nTwo.${M}\r\n`);
  });

  it("PROV-25: a marker inside code of the input is removed, not kept", () => {
    const out = markText(`\`\`\`\ncode${M}\n\`\`\``);
    expect(out).toBe("```\ncode\n```");
  });

  it("PROV-26: one marker per prose block", () => {
    const md = "# H\n\nP1\n\n- a\n- b\n\n> q\n";
    expect(count(markText(md))).toBe(5);
  });
});
