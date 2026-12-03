export interface LifecycleOptions {
  cleanup: () => Promise<void>;
  deadlineMs?: number;
  exit?: (code: number) => void;
  log?: (message: string) => void;
}
export function createLifecycle(options: LifecycleOptions) {
  let stopping = false;
  let task: Promise<void> | undefined;
  const request = (code = 0): Promise<void> => {
    if (task) return task;
    stopping = true;
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => { options.log?.("Shutdown deadline reached; exiting."); resolve(); }, options.deadlineMs ?? 8_000);
    });
    task = Promise.race([Promise.resolve().then(options.cleanup).catch(() => { options.log?.("Shutdown cleanup failed."); }), timeout])
      .then(() => { clearTimeout(timer); (options.exit ?? process.exit)(code); });
    return task;
  };
  const install = (): (() => void) => {
    const stop = () => { void request(0); };
    const message = (value: unknown) => { if (value === "shutdown") stop(); };
    process.on("SIGINT", stop); process.on("SIGTERM", stop); process.on("message", message);
    return () => { process.off("SIGINT", stop); process.off("SIGTERM", stop); process.off("message", message); };
  };
  return { request, install, get stopping() { return stopping; } };
}
