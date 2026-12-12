/** Small JSON fetch helper with timeout and retry on 429/5xx. */
export async function getJson<T>(url: string, { retries = 2, timeoutMs = 10_000 } = {}): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 429 || res.status >= 500) {
        throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
      }
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new NonRetryableError(`HTTP ${res.status} from ${url}: ${body.slice(0, 200)}`);
      }
      return (await res.json()) as T;
    } catch (err) {
      lastErr = err;
      if (err instanceof NonRetryableError) throw err;
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  }
  throw lastErr;
}

export class NonRetryableError extends Error {}
