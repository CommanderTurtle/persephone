interface Job {
  readonly code: HTMLElement;
  readonly language: string;
  readonly apply: (result: string) => void;
}

// One block at a time. A slow grammar or graph cannot block input, and expired
// streaming fragments are discarded before their source is copied to a worker.
export function renderQueue(url: string, signal: AbortSignal) {
  let worker: Worker | undefined;
  let active: Job | undefined;
  let timeout: number | undefined;
  const queued: Job[] = [];

  function stop() {
    window.clearTimeout(timeout);
    worker?.terminate();
    worker = undefined;
    active = undefined;
  }
  signal.addEventListener("abort", () => {
    queued.length = 0;
    stop();
  }, { once: true });

  function next() {
    if (signal.aborted || active) return;
    while ((active = queued.shift())) {
      const job = active;
      if (!job.code.isConnected) continue;
      try {
        const current = worker ??= new Worker(url, { type: "module" });
        const fail = () => {
          if (active !== job) return;
          stop();
          next();
        };
        current.onerror = fail;
        current.onmessage = ({ data }: MessageEvent<unknown>) => {
          if (active !== job) return;
          window.clearTimeout(timeout);
          active = undefined;
          if (job.code.isConnected && typeof data === "string") job.apply(data);
          next();
        };
        timeout = window.setTimeout(fail, 8000);
        current.postMessage({ language: job.language, source: job.code.textContent });
        return;
      } catch {
        stop();
      }
    }
  }
  return (job: Job) => {
    if (signal.aborted) return;
    queued.push(job);
    next();
  };
}
