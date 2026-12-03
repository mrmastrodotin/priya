import { stat } from "node:fs/promises";

export interface RuntimeHealthOptions {
  flags: Readonly<Record<string, boolean>>;
  databases: Readonly<Record<string, string>>;
  bridge?: () => { connected: boolean; queueDepth: number };
  uptime?: () => number;
  memory?: () => { rss: number; heapUsed: number };
}
const FLAGS = new Set(["MEMORY_TOOLS_ENABLED", "FILES_ENABLED", "TERMINAL_ENABLED", "COMPUTER_USE_ENABLED",
  "WHATSAPP_ENABLED", "WHATSAPP_BRIDGE_ENABLED", "GMAIL_ENABLED", "VOICE_ENABLED", "EXTRACT_ENABLED", "LIVE_ENABLED", "NIGHTLY_ENABLED"]);
export async function runtimeHealth(options: RuntimeHealthOptions) {
  const usage = (options.memory ?? process.memoryUsage)();
  const databases = await Promise.all(Object.entries(options.databases).map(async ([name, file]) => {
    const bytes = async (target: string) => {
      try { return (await stat(target)).size; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0; return null; }
    };
    const [main, wal, shm] = await Promise.all([bytes(file), bytes(file + "-wal"), bytes(file + "-shm")]);
    return { name, main, wal, shm, total: main === null || wal === null || shm === null ? null : main + wal + shm };
  }));
  return { uptimeSeconds: Math.floor((options.uptime ?? process.uptime)()), rssBytes: usage.rss, heapUsedBytes: usage.heapUsed,
    flags: Object.fromEntries(Object.entries(options.flags).filter(([name]) => FLAGS.has(name))),
    databases, bridge: options.bridge?.() };
}
export async function healthMessage(options: RuntimeHealthOptions): Promise<string> {
  const health = await runtimeHealth(options);
  const mb = (value: number | null) => value === null ? "unavailable" : `${(value / 1048576).toFixed(2)} MiB`;
  return ["Agent health", `Uptime: ${health.uptimeSeconds}s`, `RAM (RSS): ${mb(health.rssBytes)}; heap: ${mb(health.heapUsedBytes)}`,
    "Features: " + Object.entries(health.flags).map(([name, value]) => `${name}=${value}`).join(", "),
    ...health.databases.map((db) => `${db.name}: ${mb(db.main)} main, ${mb(db.wal)} WAL, ${mb(db.shm)} SHM; ${mb(db.total)} total`),
    ...(health.bridge ? [`WhatsApp: ${health.bridge.connected ? "connected" : "disconnected"}; queued: ${health.bridge.queueDepth}`] : [])].join("\n");
}
