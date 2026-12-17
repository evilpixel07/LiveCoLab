/**
 * Sortable position keys with room between neighbors, so later row inserts need no renumbering
 * (PROPOSAL, PRD decisions): 000000001000, 000000002000, …
 */
export function positionKey(index: number): string {
  return String((index + 1) * 1000).padStart(12, "0");
}
