/**
 * Machine-readable marker for AI-generated chat text.
 *
 * The marker is a fixed sequence of invisible characters. The app adds it to
 * assistant answers when they leave the app: on screen and on copy. Stored
 * messages and the model input never contain it.
 *
 * Format, version 1 (22 code points):
 *   1. U+2060 WORD JOINER (start).
 *   2. 16 bits: the ASCII text "AI" (0x41 0x49), most significant bit first.
 *   3. 4 bits: the format version (1), most significant bit first.
 *   4. U+2060 WORD JOINER (end).
 * A 0 bit is U+200B ZERO WIDTH SPACE. A 1 bit is U+200C ZERO WIDTH NON-JOINER.
 *
 * All three code points are Default_Ignorable in Unicode: browsers draw no
 * glyph and screen readers do not read them. The format uses no Unicode tag
 * characters and no bidi controls.
 *
 * Limits: plain-text cleaning removes the marker. It is not a cryptographic
 * watermark and it does not prove who wrote a text.
 *
 * This module is pure. It runs on the server and in the browser.
 */
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

const FRAME = "\u2060";
const ZERO = "\u200B";
const ONE = "\u200C";

/** The text the payload carries. */
export const PROVENANCE_MARKER_TEXT = "AI";
/** The format version the payload carries. */
export const PROVENANCE_MARKER_VERSION = 1;

function bits(value: number, width: number): string {
  let out = "";
  for (let i = width - 1; i >= 0; i--) out += (value >> i) & 1 ? ONE : ZERO;
  return out;
}

function encodeMarker(text: string, version: number): string {
  let payload = "";
  for (const ch of text) payload += bits(ch.charCodeAt(0), 8);
  return FRAME + payload + bits(version, 4) + FRAME;
}

/** The marker string (version 1). */
export const PROVENANCE_MARKER = encodeMarker(PROVENANCE_MARKER_TEXT, PROVENANCE_MARKER_VERSION);

/**
 * Any framed marker, also of a later version: a start, 20 payload bits, an
 * end. A lone zero-width character in a text does not match.
 */
const ANY_MARKER = /\u2060[\u200B\u200C]{20}\u2060/g;

/** True when the text holds at least one marker of any version. */
export function hasProvenanceMarker(text: string): boolean {
  ANY_MARKER.lastIndex = 0;
  return ANY_MARKER.test(text);
}

/**
 * Reads the payload of the first marker in the text. Returns null when the
 * text holds no marker.
 */
export function readProvenanceMarker(text: string): { text: string; version: number } | null {
  const match = text.match(/\u2060([\u200B\u200C]{20})\u2060/);
  if (!match) return null;
  const value = (from: number, width: number) =>
    [...match[1].slice(from, from + width)].reduce((acc, ch) => (acc << 1) | (ch === ONE ? 1 : 0), 0);
  return {
    text: String.fromCharCode(value(0, 8), value(8, 8)),
    version: value(16, 4),
  };
}

/** Removes every marker from the text. Other characters stay as they are. */
export function stripProvenanceMarkers(text: string): string {
  return text.replace(ANY_MARKER, "");
}

// ---------------------------------------------------------------------------
// Where the marker goes
// ---------------------------------------------------------------------------

/** The part of an mdast node this module reads and writes. */
export interface ProvenanceMdastNode {
  type: string;
  value?: string;
  url?: string;
  children?: ProvenanceMdastNode[];
  position?: { start: { line: number; offset?: number }; end: { line: number; offset?: number } };
}

/** Blocks whose children are prose (phrasing content). */
const PROSE_BLOCKS = new Set(["paragraph", "heading", "tableCell"]);

/**
 * Blocks that hold other blocks. The walk goes only into these, so it never
 * enters code, inline code, math, html or a link.
 */
const CONTAINERS = new Set([
  "root",
  "blockquote",
  "list",
  "listItem",
  "table",
  "tableRow",
  "footnoteDefinition",
]);

/**
 * True when a block gets no marker:
 * - It has no children.
 * - It holds one image only (the renderer shows it without a paragraph).
 * - It holds one inline code only (the renderer can show it as a code block).
 */
function skipBlock(node: ProvenanceMdastNode): boolean {
  const children = node.children ?? [];
  if (children.length === 0) return true;
  if (children.length === 1) {
    const only = children[0].type;
    if (only === "image" || only === "imageReference" || only === "inlineCode") return true;
  }
  return false;
}

/**
 * Returns the prose blocks of an mdast tree that get a marker, in document
 * order: paragraphs, headings and table cells, also inside lists, block
 * quotes and footnotes.
 */
export function provenanceTargets(tree: ProvenanceMdastNode): ProvenanceMdastNode[] {
  const found: ProvenanceMdastNode[] = [];
  const walk = (node: ProvenanceMdastNode) => {
    if (PROSE_BLOCKS.has(node.type)) {
      if (!skipBlock(node)) found.push(node);
      return;
    }
    if (CONTAINERS.has(node.type)) node.children?.forEach(walk);
  };
  walk(tree);
  return found;
}

/**
 * Adds the marker to the end of each prose block of an mdast tree, in place.
 * The marker goes into a text node after the last child, so it is never in
 * code or in a link URL. A block that already ends with a marker is left as
 * it is, so a second run changes nothing.
 */
export function markMdastTree(tree: ProvenanceMdastNode): void {
  for (const block of provenanceTargets(tree)) {
    const children = block.children!;
    const last = children[children.length - 1];
    if (last.type === "text" && typeof last.value === "string") {
      if (!last.value.endsWith(PROVENANCE_MARKER)) last.value += PROVENANCE_MARKER;
    } else {
      children.push({ type: "text", value: PROVENANCE_MARKER });
    }
  }
}

function parseMarkdown(markdown: string): ProvenanceMdastNode {
  return fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  }) as unknown as ProvenanceMdastNode;
}

/**
 * Adds the marker to markdown text: one marker at the end of each prose
 * block (paragraph, heading, list item, table cell, block quote).
 *
 * The function parses the markdown with the same rules the chat renderer
 * uses (CommonMark and GFM). Thus no marker goes into a fenced code block
 * (``` or ~~~, also in a list), an indented code block, inline code, an
 * html block or a link URL.
 *
 * Old markers are removed first, so the result is the same when the
 * function runs again on its own output.
 */
export function markText(markdown: string): string {
  const clean = stripProvenanceMarkers(markdown);
  if (clean.trim().length === 0) return clean;

  const insertAt = new Map<number, string>();
  for (const block of provenanceTargets(parseMarkdown(clean))) {
    const children = block.children!;
    const last = children[children.length - 1];
    const end = last.position?.end.offset;
    if (typeof end !== "number") continue;
    const blockStart = block.position?.start.offset ?? 0;
    // Display math ($$ ... $$) is not part of the parser rules here. A
    // marker after the closing $$ can stop it from closing, so skip it.
    if (block.type === "paragraph" && clean.slice(blockStart).startsWith("$$")) continue;
    // A bare URL (GFM autolink literal) ends at whitespace only. A marker
    // directly after it would become part of the URL, so put a space first.
    const lastStart = last.position?.start.offset ?? end;
    const source = clean.slice(lastStart, end);
    const bareUrl = last.type === "link" && !source.startsWith("[") && !source.startsWith("<");
    insertAt.set(end, bareUrl ? ` ${PROVENANCE_MARKER}` : PROVENANCE_MARKER);
  }

  let out = clean;
  for (const offset of [...insertAt.keys()].sort((a, b) => b - a)) {
    out = out.slice(0, offset) + insertAt.get(offset) + out.slice(offset);
  }
  return out;
}
