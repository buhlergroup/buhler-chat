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
 * The app always puts one space before the marker. Thus a closing `**`, `_`
 * or `~~` still closes, and a bare URL ends before the marker.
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

/** What the app adds to the end of a block: one space, then the marker. */
export const PROVENANCE_SUFFIX = ` ${PROVENANCE_MARKER}`;

/**
 * A marker of format version 1: a start, exactly 20 payload bits, an end.
 * A lone zero-width character in a text does not match.
 */
const MARKER_PATTERN = "\u2060[\u200B\u200C]{20}\u2060";
const ANY_MARKER = new RegExp(MARKER_PATTERN, "g");
/** A marker with the one space the app puts before it. */
const MARKER_WITH_SPACE = new RegExp(` ?${MARKER_PATTERN}`, "g");

/** True when the text holds at least one marker (format version 1). */
export function hasProvenanceMarker(text: string): boolean {
  ANY_MARKER.lastIndex = 0;
  return ANY_MARKER.test(text);
}

/**
 * Reads the payload of the first marker in the text. Returns null when the
 * text holds no marker.
 */
export function readProvenanceMarker(text: string): { text: string; version: number } | null {
  const match = text.match(new RegExp(`\u2060([\u200B\u200C]{20})\u2060`));
  if (!match) return null;
  const value = (from: number, width: number) =>
    [...match[1].slice(from, from + width)].reduce((acc, ch) => (acc << 1) | (ch === ONE ? 1 : 0), 0);
  return {
    text: String.fromCharCode(value(0, 8), value(8, 8)),
    version: value(16, 4),
  };
}

/**
 * Removes every marker from the text, with the one space before it.
 * Other characters stay as they are.
 */
export function stripProvenanceMarkers(text: string): string {
  return text.replace(MARKER_WITH_SPACE, "");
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

/**
 * Blocks whose children are prose (phrasing content). Table cells are not
 * in the list: table copy and download controls read the cell text, and a
 * marker there turns numbers into text.
 */
const PROSE_BLOCKS = new Set(["paragraph", "heading"]);

/**
 * Blocks that hold other blocks. The walk goes only into these, so it never
 * enters code, inline code, math, html, a table or a link.
 */
const CONTAINERS = new Set(["root", "blockquote", "list", "listItem", "footnoteDefinition"]);

/** A block gets a marker only with at least this many words... */
export const MIN_MARKED_WORDS = 3;
/** ...and at least this many characters of plain text. */
export const MIN_MARKED_CHARS = 20;
/** Above this size (in UTF-16 code units) markText returns the text unchanged. */
export const MAX_MARKED_TEXT_LENGTH = 200 * 1024;

/** The plain text of a block: text, inline code and the text of links. */
function plainText(node: ProvenanceMdastNode): string {
  if (typeof node.value === "string" && (node.type === "text" || node.type === "inlineCode")) return node.value;
  return (node.children ?? []).map(plainText).join("");
}

/** A line that starts with $$ (display math, which the parser here does not know). */
const DISPLAY_MATH_LINE = /(^|\n)[ \t]*\$\$/;

/**
 * True when a block gets no marker:
 * - It has no children.
 * - It holds one image only (the renderer shows it without a paragraph).
 * - It holds one inline code only (the renderer can show it as a code block).
 * - It is short: fewer than 3 words or fewer than 20 characters. Numbers,
 *   ids, host names and one-word list items stay clean.
 * - It holds a line that starts with $$ (display math).
 */
function skipBlock(node: ProvenanceMdastNode): boolean {
  const children = node.children ?? [];
  if (children.length === 0) return true;
  if (children.length === 1) {
    const only = children[0].type;
    if (only === "image" || only === "imageReference" || only === "inlineCode") return true;
  }
  const text = stripProvenanceMarkers(plainText(node)).trim();
  if (text.length < MIN_MARKED_CHARS) return true;
  if (text.split(/\s+/).filter(Boolean).length < MIN_MARKED_WORDS) return true;
  if (DISPLAY_MATH_LINE.test(text)) return true;
  return false;
}

/**
 * Returns the prose blocks of an mdast tree that get a marker, in document
 * order: paragraphs and headings, also inside lists, block quotes and
 * footnotes.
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
 * Adds a space and the marker to the end of each prose block of an mdast
 * tree, in place. They go into a text node after the last child, so they are
 * never in code or in a link. A block that already ends with a marker is left
 * as it is, so a second run changes nothing.
 */
export function markMdastTree(tree: ProvenanceMdastNode): void {
  for (const block of provenanceTargets(tree)) {
    const children = block.children!;
    const last = children[children.length - 1];
    if (last.type === "text" && typeof last.value === "string") {
      if (!last.value.endsWith(PROVENANCE_MARKER)) last.value += PROVENANCE_SUFFIX;
    } else {
      children.push({ type: "text", value: PROVENANCE_SUFFIX });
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
 * Adds the marker to markdown text: a space and one marker at the end of each
 * prose block (paragraph, heading, list item, block quote) that is not short.
 *
 * The function parses the markdown with the same rules the chat renderer
 * uses (CommonMark and GFM). Thus no marker goes into a fenced code block
 * (``` or ~~~, also in a list), an indented code block, inline code, an
 * html block, a table or a link.
 *
 * Old markers are removed first, so the result is the same when the
 * function runs again on its own output. A text over 200 KB is returned
 * without a change (the copy must stay fast).
 */
export function markText(markdown: string): string {
  const clean = stripProvenanceMarkers(markdown);
  if (clean.trim().length === 0 || clean.length > MAX_MARKED_TEXT_LENGTH) return clean;

  const offsets: number[] = [];
  for (const block of provenanceTargets(parseMarkdown(clean))) {
    const children = block.children!;
    const end = children[children.length - 1].position?.end.offset;
    if (typeof end === "number") offsets.push(end);
  }
  offsets.sort((a, b) => a - b);

  // One pass, in document order: copy each slice once.
  const parts: string[] = [];
  let from = 0;
  for (const offset of offsets) {
    if (offset < from) continue;
    parts.push(clean.slice(from, offset), PROVENANCE_SUFFIX);
    from = offset;
  }
  parts.push(clean.slice(from));
  return parts.join("");
}
