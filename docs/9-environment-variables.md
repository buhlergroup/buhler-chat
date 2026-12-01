# Environment Variables

Refer to the [`.env.example`](../src/.env.example) for the required environment variables

## AI provenance marker

The app can mark AI answers in a machine-readable way. The marker is a short, fixed sequence of invisible characters. It helps a reader or a tool find out that a text came from an AI system.

### What the app marks

- Assistant answers from a model only. User messages and fixed texts of the app (for example "the result could not be saved") get no marker.
- The rendered answer on screen: one space and one marker at the end of each prose block (paragraph, heading, list item, block quote).
- The text of the "Copy" button of an answer: the same, one space and one marker at the end of each prose block.
- The admin view of a chat shows and copies an answer with the same markers.
- Short blocks get no marker. A block gets a marker only when its text has at least 3 words and at least 20 characters. Thus numbers, ids, host names and one-word list items stay clean.
- Tables get no marker. The copy and download controls of a table read the cell text, and a marker in a cell turns a number into text.
- Code blocks, inline code and blocks with a `$$` line (display math) never get a marker. The copy button of a code block copies the exact code.
- The space before the marker keeps the markdown intact: a closing `**`, `_` or `~~` still closes, and a bare URL ends before the marker.
- The stored messages do not change, and the app adds no marker to the text that goes to the model. On the Copilot runtime path the app also removes markers from user input before the model gets it (the message, a large paste that goes to a file, the earlier turns and the history summary), so a pasted answer adds no noise.

### Settings

| Variable | Default | Effect |
| --- | --- | --- |
| `TEXT_PROVENANCE_MARKER` | `on` | `off`, `false`, `0` or `no` turn the marker off. An unknown value keeps the marker on and logs one warning. |
| `PROVIDER_TEXT_WATERMARK_MODELS` | empty | Comma-separated model ids, as in the model config (for example `gpt-6.2-sol,gpt-6-luna`). Use it for models whose deployment watermarks text in the model itself. Answers of these models get no app marker. Empty means every answer gets the app marker. |

An answer that has no stored model (an answer from before this feature) gets the marker. On the Copilot runtime path the stream names the model at its start, so the decision is correct while the answer streams.

### Format (version 1)

The marker has 22 code points:

1. `U+2060` WORD JOINER (start).
2. 16 bits: the ASCII text `AI` (`0x41 0x49`), most significant bit first.
3. 4 bits: the format version (`1`).
4. `U+2060` WORD JOINER (end).

A 0 bit is `U+200B` ZERO WIDTH SPACE. A 1 bit is `U+200C` ZERO WIDTH NON-JOINER. The app puts one normal space before each marker. All three code points are default-ignorable in Unicode: browsers show no glyph and screen readers do not read them. The format uses no Unicode tag characters and no bidi controls.

### How to detect it

Use the functions in `src/features/common/provenance/text-provenance-marker.ts`:

- `hasProvenanceMarker(text)`: true when the text holds a marker.
- `readProvenanceMarker(text)`: the payload (`{ text: "AI", version: 1 }`) or `null`.
- `stripProvenanceMarkers(text)`: the text without markers (and without the one space before each marker).

Other tools can search for the regular expression `\u2060[\u200B\u200C]{20}\u2060`.

Detection matches format version 1 only (exactly 20 payload bits). A later format with a different payload length needs a new pattern.

### Limits

- The marker is not a cryptographic watermark. It does not prove who wrote a text.
- Plain-text cleaning, some editors and some copy paths remove invisible characters, and with them the marker. A person can remove the marker on purpose.
- An answer that holds only a table, only code or only short blocks gets no marker.
- The "Copy" button of an answer removes marker sequences that the model wrote inside code. The rendered code block on screen shows the code exactly as the model wrote it.
- Some editors (for example VS Code) show invisible Unicode characters as visible marks.
- Each marked block is 23 characters longer (one space and 22 marker characters). Fields with a length limit count them.
- Some mail filters flag runs of zero-width characters.
- A double-click on the last word of a block can also select the marker.
