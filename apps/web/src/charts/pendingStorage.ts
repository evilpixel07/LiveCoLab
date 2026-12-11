// Where the chart editor mirrors a user's pending edits: `sessionStorage`, one key per signed-in
// user and chart. Kept apart from the chart store so the auth provider can clear the mirror on
// sign-out without loading the editor.

const PREFIX = "livecolab:pending:";

/** The `sessionStorage` key of one user's pending queue for one chart. */
export function pendingStorageKey(userId: string, chartId: string): string {
  return `${PREFIX}${userId}:${chartId}`;
}

/** The tab's `sessionStorage`, or null when the browser blocks it. */
export function browserSessionStorage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Removes every mirrored pending edit and returns how many there were, for the notice shown
 * when a session ends with edits that were not saved.
 */
export function discardPendingEdits(
  storage: Pick<Storage, "length" | "key" | "getItem" | "removeItem"> | null,
): number {
  if (storage === null) return 0;
  let count = 0;
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (!key?.startsWith(PREFIX)) continue;
      try {
        const queue: unknown = JSON.parse(storage.getItem(key) ?? "[]");
        if (Array.isArray(queue)) count += queue.length;
      } catch {
        // A malformed entry holds no edits the editor would send.
      }
    }
  } catch {
    // Storage disabled: nothing was mirrored.
  }
  clearPendingEdits(storage, null);
  return count;
}

/** The sign-in notice after a session ended, saying how many unsaved edits were discarded. */
export function sessionEndedNotice(discarded: number): string {
  if (discarded === 0) return "Your session ended. Sign in again to continue.";
  const edits = discarded === 1 ? "1 unsaved edit was" : `${discarded} unsaved edits were`;
  return `Your session ended, so ${edits} discarded. Sign in again to continue.`;
}

/**
 * Removes mirrored pending edits that do not belong to `keepUserId`; with null, removes them
 * all. Called on sign-out and whenever a different user signs in, so one user's unsaved edits
 * are never sent under another user's session.
 */
export function clearPendingEdits(
  storage: Pick<Storage, "length" | "key" | "removeItem"> | null,
  keepUserId: string | null,
): void {
  if (storage === null) return;
  const keep = keepUserId === null ? null : `${PREFIX}${keepUserId}:`;
  try {
    const stale: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key?.startsWith(PREFIX) && (keep === null || !key.startsWith(keep))) stale.push(key);
    }
    for (const key of stale) storage.removeItem(key);
  } catch {
    // Storage disabled: nothing was mirrored.
  }
}
