export class AttemptBoundaryError extends Error {
  constructor(readonly kind: "cancelled" | "timed_out") {
    super(kind === "cancelled" ? "Attempt cancelled" : "Attempt timed out");
    this.name = "AttemptBoundaryError";
  }
}

/** Bound an already-started operation and observe its rejection even after a stop. */
export function withAttemptBoundary<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  timeoutMs?: number,
  abortOnTimeout?: () => void,
): Promise<T> {
  if (signal.aborted) {
    // Starting the operation may have synchronously cancelled its own signal.
    void promise.catch(() => {});
    return Promise.reject(new AttemptBoundaryError("cancelled"));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      settle();
    };
    const onAbort = (): void => finish(() => reject(new AttemptBoundaryError("cancelled")));
    signal.addEventListener("abort", onAbort, { once: true });
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            finish(() => reject(new AttemptBoundaryError("timed_out")));
            abortOnTimeout?.();
          }, timeoutMs);
    promise.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}
