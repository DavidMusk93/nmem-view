// Small TTL caches for the SPA. nmem-view content is immutable, so a memory
// body can be cached far longer than a list page; SSE change events clear the
// list/graph caches so the reader keeps working while offline-ish or slow.
import type { MemoryDetail, MemoryGraphResponse, MemoryListResponse } from './types';

class TtlCache<T> {
  private map = new Map<string, { value: T; at: number }>();

  constructor(
    private ttlMs: number,
    private maxEntries = 250,
  ) {}

  get(key: string): T | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (this.ttlMs >= 0 && Date.now() - hit.at > this.ttlMs) {
      this.map.delete(key);
      return undefined;
    }
    // refresh LRU position
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  set(key: string, value: T): void {
    this.map.delete(key);
    this.map.set(key, { value, at: Date.now() });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  clear(): void {
    this.map.clear();
  }
}

/** Immutable memory bodies: cache for 30 minutes. */
export const memoryCache = new TtlCache<MemoryDetail>(30 * 60_000, 300);
/** Relation subgraphs follow store changes: 10 minutes. */
export const graphCache = new TtlCache<MemoryGraphResponse>(10 * 60_000, 120);
/** List pages: 60 seconds, so paging back and forth is instant. */
export const listCache = new TtlCache<MemoryListResponse>(60_000, 120);

export function clearVolatileCaches(): void {
  listCache.clear();
  graphCache.clear();
}
