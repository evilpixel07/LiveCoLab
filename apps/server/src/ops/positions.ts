// Row position keys (PRD decision D31): decimal digit strings compared as text, read in
// (position, row_id) order. New datasets space their rows 1000 apart in 12 digits; an inserted
// row gets a key strictly between its neighbors, so no other row is ever renumbered and row IDs
// never change.

/**
 * A key strictly between `before` and `after` in text order. `before` is "" for the first
 * place; `after` is null for the last. Every key this returns ends in a nonzero digit, so no key
 * is another key followed by zeros, which keeps text order and the order of the keys as decimal
 * fractions the same. Requires `before < after`.
 */
export function positionBetween(before: string, after: string | null): string {
  if (after !== null && before >= after) {
    throw new RangeError(`no key between "${before}" and "${after}"`);
  }
  let key = "";
  // Once a digit below `after`'s is chosen, any longer key is below `after`: no upper bound.
  let upper = after;
  for (let index = 0; ; index += 1) {
    const low = index < before.length ? Number(before[index]) : 0;
    const high = upper === null ? 10 : index < upper.length ? Number(upper[index]) : 0;
    if (high - low >= 2) return key + String(Math.floor((low + high) / 2));
    key += String(low);
    if (high - low === 1) upper = null;
  }
}

/** The key after the last row (`last` null: the dataset is empty). */
export function positionAfter(last: string | null): string {
  return positionBetween(last ?? "", null);
}
