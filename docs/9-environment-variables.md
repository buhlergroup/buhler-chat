# Environment Variables

Refer to the [`.env.example`](../src/.env.example) for the required environment variables

## AI provenance marker

The app can mark AI answers in a machine-readable way. The marker is a short, fixed sequence of invisible characters. It helps a reader or a tool find out that a text came from an AI system.

### What the app marks

- Assistant answers only. User messages get no marker.
- The rendered answer on screen: one marker at the end of each prose block (paragraph, heading, list item, table cell, block quote).
- The text of the "Copy" button of an answer: one marker at the end of each prose block.
- Code blocks and inline code never get a marker. The copy button of a code block copies the exact code.
- The stored messages do not change, and the app adds no marker to the text that goes to the model. On the Copilot runtime path the app also removes markers from user input before the model gets it, so a pasted answer adds no noise.

### Settings

| Variable | Default | Effect |
| --- | --- | --- |
| `TEXT_PROVENANCE_MARKER` | `on` | `off`, `false`, `0` or `no` turn the marker off. |
| `PROVIDER_TEXT_WATERMARK_MODELS` | empty | Comma-separated model ids, as in the model config (for example `gpt-6.2-sol,gpt-6-luna`). Use it for models whose deployment watermarks text in the model itself. Answers of these models get no app marker. Empty means every answer gets the app marker. |

An answer that has no stored model (an answer from before this feature) gets the marker.

### Format (version 1)

The marker has 22 code points:

1. `U+2060` WORD JOINER (start).
2. 16 bits: the ASCII text `AI` (`0x41 0x49`), most significant bit first.
3. 4 bits: the format version (`1`).
4. `U+2060` WORD JOINER (end).

A 0 bit is `U+200B` ZERO WIDTH SPACE. A 1 bit is `U+200C` ZERO WIDTH NON-JOINER. All three code points are default-ignorable in Unicode: browsers show no glyph and screen readers do not read them. The format uses no Unicode tag characters and no bidi controls.

### How to detect it

Use the functions in `src/features/common/provenance/text-provenance-marker.ts`:

- `hasProvenanceMarker(text)`: true when the text holds a marker of any version.
- `readProvenanceMarker(text)`: the payload (`{ text: "AI", version: 1 }`) or `null`.
- `stripProvenanceMarkers(text)`: the text without markers.

Other tools can search for the regular expression `\u2060[\u200B\u200C]{20}\u2060`.

### Limits

- The marker is not a cryptographic watermark. It does not prove who wrote a text.
- Plain-text cleaning, some editors and some copy paths remove invisible characters, and with them the marker.
- A person can remove the marker on purpose.
