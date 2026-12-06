/**
 * Key-value cache with a per-entry TTL. Async so a network-backed implementation (Redis) fits without
 * changing callers. Values must survive a JSON round trip: implementations store a serialized copy.
 */
export interface Cache {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T, ttlMs: number): Promise<void>;
}
