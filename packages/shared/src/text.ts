/**
 * Whether PostgreSQL can store the text: no U+0000, and no half of a surrogate pair. Every schema
 * that takes free text checks it, so that such text is refused as invalid instead of failing when
 * it is saved.
 */
export function isSavable(text: string): boolean {
  return !text.includes("\0") && !/\p{Surrogate}/u.test(text);
}

export const UNSAVABLE_TEXT = { error: "The text has a character we can’t save." };
