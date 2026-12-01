import { markMdastTree, type ProvenanceMdastNode } from '@/features/common/provenance/text-provenance-marker';

/**
 * remark plugin: adds the AI provenance marker (see text-provenance-marker.ts)
 * as a text node at the end of each prose block of a rendered answer:
 * paragraphs, headings, list item paragraphs, table cells and block quote
 * paragraphs.
 *
 * - It runs on the markdown tree, so code blocks, inline code, html and link
 *   URLs never get a marker. A code block copy button copies exact code.
 * - It changes the rendered tree only. The stored message and the text the
 *   model gets stay as they are.
 * - It is idempotent: a block that already ends with a marker keeps one
 *   marker. Streamdown parses the text again on each chunk, so a streamed
 *   answer gets one marker per block and no flicker.
 */
export function remarkProvenanceMarker() {
  return (tree: ProvenanceMdastNode) => markMdastTree(tree);
}
