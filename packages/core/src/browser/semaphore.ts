/** First come, first served concurrency limit. */
export class Semaphore {
  readonly capacity: number;
  readonly #queue: Array<() => void> = [];
  #active = 0;

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError("Semaphore capacity must be a positive integer");
    this.capacity = capacity;
  }

  get active(): number {
    return this.#active;
  }

  get waiting(): number {
    return this.#queue.length;
  }

  /** Resolves to a release function that is safe to call more than once. */
  async acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.#active < this.capacity) this.#active += 1;
    else await this.#waitForTurn(signal);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.#queue.shift();
      // The slot goes straight to the next waiter, so a newcomer cannot overtake the queue.
      if (next === undefined) this.#active -= 1;
      else next();
    };
  }

  #waitForTurn(signal: AbortSignal | undefined): Promise<void> {
    return new Promise((resolve, reject) => {
      const grant = (): void => {
        signal?.removeEventListener("abort", cancel);
        resolve();
      };
      const cancel = (): void => {
        this.#queue.splice(this.#queue.indexOf(grant), 1);
        reject(signal?.reason);
      };
      this.#queue.push(grant);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }
}
