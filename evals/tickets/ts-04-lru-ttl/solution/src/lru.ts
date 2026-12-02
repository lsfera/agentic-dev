export interface LruOptions {
  now?: () => number;
}

interface Entry<V> {
  value: V;
  expiresAt: number | undefined;
}

export class LruCache<V> {
  #max: number;
  #now: () => number;
  #map = new Map<string, Entry<V>>();

  constructor(max: number, opts: LruOptions = {}) {
    this.#max = max;
    this.#now = opts.now ?? Date.now;
  }

  #expired(e: Entry<V>): boolean {
    return e.expiresAt !== undefined && this.#now() >= e.expiresAt;
  }

  get(key: string): V | undefined {
    const e = this.#map.get(key);
    if (!e) return undefined;
    this.#map.delete(key);
    if (this.#expired(e)) return undefined;
    this.#map.set(key, e);
    return e.value;
  }

  set(key: string, value: V, ttlMs?: number): void {
    this.#map.delete(key);
    this.#map.set(key, { value, expiresAt: ttlMs ? this.#now() + ttlMs : undefined });
    if (this.#map.size > this.#max) {
      const oldest = this.#map.keys().next().value!;
      this.#map.delete(oldest);
    }
  }

  get size(): number {
    for (const [k, e] of this.#map) if (this.#expired(e)) this.#map.delete(k);
    return this.#map.size;
  }
}
