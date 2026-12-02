export interface RetryOptions {
  retries: number;
  delayMs: number;
  sleep?: (ms: number) => Promise<void>;
}

export async function retry<T>(fn: () => Promise<T>, opts: RetryOptions): Promise<T> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let lastError: unknown;
  for (let attempt = 0; attempt < opts.retries; attempt++) {
    try {
      return await fn();
    } catch (e) {
      lastError = e;
      await sleep(opts.delayMs);
    }
  }
  throw lastError;
}
