/**
 * In-process memoization for things that are stable for minutes at a
 * time: who you are, a project's teams, a work item type's states, the
 * org's repo list. The CLI exits after one command so this barely
 * matters there; the MCP server is long-lived, and it's what turns a
 * second or third tool call into zero requests for this metadata.
 *
 * Failures are not cached — the next call simply tries again.
 */
const store = new Map<string, { expiresAt: number; value: Promise<unknown> }>();

export const FIVE_MINUTES = 5 * 60 * 1000;
export const ONE_HOUR = 60 * 60 * 1000;

export function memo<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const hit = store.get(key);
  if (hit && hit.expiresAt > now) return hit.value as Promise<T>;
  const value = load();
  store.set(key, { expiresAt: now + ttlMs, value });
  value.catch(() => {
    if (store.get(key)?.value === value) store.delete(key);
  });
  return value;
}

/** For tests, and for writes that make a cached answer stale. */
export function clearMemo(prefix = ''): void {
  for (const key of store.keys()) {
    if (key.startsWith(prefix)) store.delete(key);
  }
}
