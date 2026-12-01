import type { UIMessage } from "ai";
import {
  hasProvenanceMarker,
  stripProvenanceMarkers,
} from "@/features/common/provenance/text-provenance-marker";

/**
 * Removes AI provenance markers from the text of user messages before they go
 * to the model. A user can paste a marked answer into the input field; the
 * markers add no meaning, only noise.
 *
 * - Only user messages change. Assistant rows are stored without markers.
 * - A message without a marker stays the same object.
 * - The function is deterministic, so the same stored history gives the same
 *   model input on every turn (prompt cache).
 * - The stored messages stay as they are.
 */
export function withoutUserProvenanceMarkers(messages: UIMessage[]): UIMessage[] {
  return messages.map((message) => {
    if (message.role !== "user") return message;
    const marked = message.parts.some((p) => p.type === "text" && hasProvenanceMarker(p.text));
    if (!marked) return message;
    return {
      ...message,
      parts: message.parts.map((p) =>
        p.type === "text" ? { ...p, text: stripProvenanceMarkers(p.text) } : p,
      ),
    };
  });
}

/**
 * Removes AI provenance markers from the text of stored user and assistant
 * rows, for the history trim plan and the history summariser. Tool rows and
 * rows without a marker stay the same objects. The stored rows do not change.
 */
export function withoutProvenanceMarkersInRows<T extends { role: string; content: string }>(rows: T[]): T[] {
  return rows.map((row) =>
    (row.role === "user" || row.role === "assistant") &&
    typeof row.content === "string" &&
    hasProvenanceMarker(row.content)
      ? { ...row, content: stripProvenanceMarkers(row.content) }
      : row,
  );
}
