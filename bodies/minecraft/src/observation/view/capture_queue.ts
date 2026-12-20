/** Join identical requests until framing starts. Retire a timed-out renderer before the next draw. */
export class CaptureQueue<T> {
  private tail = Promise.resolve();
  private readonly waiting = new Map<string, Promise<T[]>>();
  private readonly cancel = new Set<() => void>();

  schedule(
    key: string,
    budget: number,
    render: (deadline: number, started: () => void) => Promise<T[]>,
    timeout: (active: boolean) => void,
  ): Promise<T[]> {
    const shared = this.waiting.get(key);
    if (shared) return shared;
    if (this.cancel.size >= 3 || !(budget > 0)) return Promise.resolve([]);
    const deadline = performance.now() + budget;
    let active = false;
    let settled = false;
    let finish!: (frames: T[]) => void;
    const result = new Promise<T[]>((resolve) => {
      finish = resolve;
    });
    this.waiting.set(key, result);
    const release = () => {
      if (this.waiting.get(key) === result) this.waiting.delete(key);
    };
    const settle = (frames: T[]) => {
      if (settled) return;
      settled = true;
      release();
      clearTimeout(timer);
      this.cancel.delete(stop);
      finish(frames);
    };
    const stop = () => settle([]);
    const timer = setTimeout(() => {
      stop();
      timeout(active);
    }, budget);
    this.cancel.add(stop);
    // Wait for the bounded result, never a vendor promise that can outlive its browser.
    this.tail = this.tail.then(async () => {
      if (settled || performance.now() >= deadline) return stop();
      active = true;
      void Promise.resolve()
        .then(() => (settled ? [] : render(deadline, release)))
        .then((frames) => settle(performance.now() <= deadline ? frames : []), stop);
      await result;
    });
    return result;
  }

  close(): void {
    for (const cancel of this.cancel) cancel();
  }
}
