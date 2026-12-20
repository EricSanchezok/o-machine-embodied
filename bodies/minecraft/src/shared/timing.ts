/**
 * `shared/timing.ts` — Generic async delay helpers shared across all layers.
 *
 * Boundary: zero internal imports.
 */

/** Long searches must release the event loop for control, observations and cancellation. */
export const DEFAULT_SLICE_BUDGET_MS = 30;

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timeoutHandle = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timeoutHandle);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
