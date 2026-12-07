/**
 * Text as a person is shown it: in the approval prompt, on the approval page,
 * and in a passkey's name. Kept apart from the pages and the gate so each can
 * use it without depending on the other.
 */

/**
 * Remove the characters that change how text reads without being seen.
 *
 * Format characters (`\p{Cf}`: bidirectional overrides such as U+202E,
 * zero-width spaces and joiners) and the rest of Unicode's default-ignorable
 * set (Hangul fillers, variation selectors, the combining grapheme joiner). An
 * override can make `gro.elpmaxe@` display as `@example.org`, and a run of
 * Hangul fillers is a wide blank that does not collapse like spaces do, so it
 * can push the rest of a line out of view.
 *
 * Used for everything a person approves: the prompt and the approval page.
 */
export function withoutInvisible(text: string): string {
  return text.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]+/gu, '');
}
