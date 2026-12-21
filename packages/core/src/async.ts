/** Largest delay Node's timers support. Anything above it would fire immediately. */
export const MAX_TIMER_MS = 2_147_483_647;

export interface DeadlineOptions<T> {
  timeoutMs: number;
  onTimeout: () => Error;
  /** Aborting rejects with the signal's reason. */
  signal?: AbortSignal;
  /** Receives a result that arrives after the deadline, so a late resource is not leaked. */
  dispose?: (late: T) => void;
}

/** Waits for `work`, but no longer than the deadline and only until the signal aborts. */
export function withDeadline<T>(work: Promise<T>, options: DeadlineOptions<T>): Promise<T> {
  const { signal, dispose } = options;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      finish();
    };
    const onAbort = (): void => settle(() => reject(signal?.reason));
    const timer = setTimeout(() => settle(() => reject(options.onTimeout())), options.timeoutMs);

    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    work.then(
      (value) => (settled ? dispose?.(value) : settle(() => resolve(value))),
      (error: unknown) => settle(() => reject(error)),
    );
  });
}

export interface HeartbeatOptions {
  /** How long the remote side keeps the claim without a renewal. Renewed every third of it. */
  ttlMs: number;
  /** Resolves to false once the claim belongs to someone else. */
  renew: () => Promise<boolean>;
  /** Called at most once, when the claim is gone or could not be confirmed for a whole TTL. */
  onLost: () => void;
  onError?: (error: unknown) => void;
}

/** Keeps a lock or lease alive. Returns a function that stops the timers. */
export function startHeartbeat(options: HeartbeatOptions): () => void {
  const { ttlMs, renew } = options;
  let stopped = false;
  let deadline = setTimeout(lose, ttlMs);
  const interval = setInterval(() => void beat(), ttlMs / 3);
  deadline.unref();
  interval.unref();

  function stop(): void {
    stopped = true;
    clearTimeout(deadline);
    clearInterval(interval);
  }

  function lose(): void {
    if (stopped) return;
    stop();
    options.onLost();
  }

  async function beat(): Promise<void> {
    // Measured from before the call: the TTL may restart as early as the request is sent.
    const sentAt = performance.now();
    try {
      const held = await renew();
      if (stopped) return;
      if (!held) {
        lose();
        return;
      }
      clearTimeout(deadline);
      deadline = setTimeout(lose, Math.max(0, ttlMs - (performance.now() - sentAt)));
      deadline.unref();
    } catch (error) {
      if (!stopped) options.onError?.(error);
    }
  }

  return stop;
}
