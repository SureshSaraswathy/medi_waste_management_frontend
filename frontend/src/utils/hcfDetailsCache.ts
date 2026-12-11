/**
 * One request per distinct HCF.
 *
 * A page that lists records of many HCFs asks this cache for each HCF instead of calling the API once per record:
 *   - an HCF that was already loaded (and is still fresh) is answered from memory;
 *   - concurrent requests for the same HCF share ONE request in flight (repeated renders, React StrictMode effects, two
 *     overlapping page loads);
 *   - a FAILED request is not remembered, so the next page load tries that HCF again, and one failure never affects the others;
 *   - entries expire after `ttlMs`, and `clear()` drops everything (e.g. when the company list is reloaded). An answer that was
 *     still in flight when `clear()` was called is returned to its caller but is not stored.
 * No dependencies: it takes the fetch function as an argument, so it is unit-testable in plain Node.
 */
export class HcfDetailsCache<T> {
  private readonly entries = new Map<string, { value: T; at: number }>();
  private readonly inFlight = new Map<string, Promise<T>>();
  private epoch = 0;

  constructor(
    private readonly fetcher: (id: string) => Promise<T>,
    private readonly ttlMs: number = 5 * 60 * 1000,
    private readonly now: () => number = () => Date.now(),
  ) {}

  get(id: string): Promise<T> {
    const hit = this.entries.get(id);
    if (hit && this.now() - hit.at < this.ttlMs) return Promise.resolve(hit.value);

    const pending = this.inFlight.get(id);
    if (pending) return pending;

    const epoch = this.epoch;
    const request: Promise<T> = this.fetcher(id)
      .then((value) => {
        if (epoch === this.epoch) this.entries.set(id, { value, at: this.now() });
        return value;
      })
      .finally(() => {
        if (this.inFlight.get(id) === request) this.inFlight.delete(id);
      });
    this.inFlight.set(id, request);
    return request;
  }

  /** Forget every loaded HCF (the next get() asks the API again). */
  clear(): void {
    this.epoch += 1;
    this.entries.clear();
    this.inFlight.clear();
  }

  /** How many HCFs are currently remembered (for tests and diagnostics). */
  get size(): number {
    return this.entries.size;
  }
}
