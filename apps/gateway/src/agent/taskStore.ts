import { DatabaseSync } from "node:sqlite";

export type TaskStatus = "running" | "awaiting_approval" | "paused" | "done" | "failed" | "cancelled";
export interface TaskRow {
  id: number; title: string; question: string; status: TaskStatus;
  plan: string[]; stepIndex: number; systemPrompt: string; observation: string;
  strategyIds: number[]; actions: string[]; result: string | null; error: string | null;
  created_at: string; updated_at: string;
}
export interface TrajectoryRow {
  id: number; taskId: number; channel: string; question: string; title: string;
  plan: string[]; actions: string[]; strategies: number[];
  outcome: string; reply: string; created_at: string;
}

const LIMITS = { title: 200, question: 1600, planStep: 200, system: 16_000, observation: 1200, result: 6000, error: 400, action: 200, reply: 4000 } as const;
const MAX_ACTIONS = 40;

/** Operational task state in its own file: transient, restart-resumable, never mixed into priya.db memory. */
export class TaskStore {
  private db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.prepare("PRAGMA journal_mode = WAL").run();
    this.db.prepare("PRAGMA busy_timeout = 5000").run();
    this.db.prepare(`CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, question TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running', plan TEXT NOT NULL DEFAULT '[]', step_index INTEGER NOT NULL DEFAULT 0,
      system_prompt TEXT NOT NULL DEFAULT '', observation TEXT NOT NULL DEFAULT '',
      strategy_ids TEXT NOT NULL DEFAULT '[]', result TEXT, error TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`).run();
    // Databases created before action tracking get the column without touching rows.
    const columns = new Set((this.db.prepare("PRAGMA table_info(tasks)").all() as Array<Record<string, unknown>>).map((row) => String(row.name)));
    if (!columns.has("actions")) this.db.prepare("ALTER TABLE tasks ADD COLUMN actions TEXT NOT NULL DEFAULT '[]'").run();
    this.db.prepare("CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status, id)").run();
    this.db.prepare(`CREATE TABLE IF NOT EXISTS trajectories (
      id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL, channel TEXT NOT NULL DEFAULT 'unknown',
      question TEXT NOT NULL, title TEXT NOT NULL, plan TEXT NOT NULL DEFAULT '[]',
      actions TEXT NOT NULL DEFAULT '[]', strategies TEXT NOT NULL DEFAULT '[]',
      outcome TEXT NOT NULL, reply TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
    )`).run();
  }

  private parse(row: Record<string, unknown>): TaskRow {
    const list = (raw: unknown, cap: number, width: number): string[] => {
      try { const parsed: unknown = JSON.parse(String(raw ?? "[]")); return Array.isArray(parsed) ? parsed.map(String).slice(0, cap).map((item) => item.slice(0, width)) : []; }
      catch { return []; }
    };
    let strategyIds: number[] = [];
    try { const parsed: unknown = JSON.parse(String(row.strategy_ids ?? "[]")); if (Array.isArray(parsed)) strategyIds = parsed.map(Number).filter(Number.isSafeInteger).slice(0, 20); } catch { /* keep empty */ }
    return { id: Number(row.id), title: String(row.title), question: String(row.question), status: String(row.status) as TaskStatus,
      plan: list(row.plan, 6, LIMITS.planStep), stepIndex: Number(row.step_index), systemPrompt: String(row.system_prompt),
      observation: String(row.observation), strategyIds, actions: list(row.actions, MAX_ACTIONS, LIMITS.action),
      result: row.result == null ? null : String(row.result), error: row.error == null ? null : String(row.error),
      created_at: String(row.created_at), updated_at: String(row.updated_at) };
  }

  create(input: { title: string; question: string; plan: string[]; systemPrompt: string; strategyIds: number[] }): number {
    const now = new Date().toISOString();
    const result = this.db.prepare(`INSERT INTO tasks(title, question, status, plan, step_index, system_prompt, observation,
      strategy_ids, actions, created_at, updated_at) VALUES (?, ?, 'running', ?, 0, ?, '', ?, '[]', ?, ?)`)
      .run(String(input.title ?? "").slice(0, LIMITS.title), String(input.question ?? "").slice(0, LIMITS.question),
        JSON.stringify(input.plan.map((step) => String(step).slice(0, LIMITS.planStep))),
        String(input.systemPrompt ?? "").slice(0, LIMITS.system), JSON.stringify(input.strategyIds.slice(0, 20)), now, now);
    return Number(result.lastInsertRowid);
  }

  update(id: number, patch: { status?: TaskStatus; stepIndex?: number; observation?: string; actions?: string[]; result?: string | null; error?: string | null }): void {
    const sets: string[] = ["updated_at = ?"];
    const values: Array<string | number | null> = [new Date().toISOString()];
    if (patch.status !== undefined) { sets.push("status = ?"); values.push(patch.status); }
    if (patch.stepIndex !== undefined) { sets.push("step_index = ?"); values.push(Math.max(0, Math.floor(patch.stepIndex))); }
    if (patch.observation !== undefined) { sets.push("observation = ?"); values.push(String(patch.observation).slice(0, LIMITS.observation)); }
    if (patch.actions !== undefined) { sets.push("actions = ?"); values.push(JSON.stringify(patch.actions.slice(0, MAX_ACTIONS))); }
    if (patch.result !== undefined) { sets.push("result = ?"); values.push(patch.result === null ? null : String(patch.result).slice(0, LIMITS.result)); }
    if (patch.error !== undefined) { sets.push("error = ?"); values.push(patch.error === null ? null : String(patch.error).slice(0, LIMITS.error)); }
    values.push(id);
    this.db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }

  get(id: number): TaskRow | null {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.parse(row) : null;
  }

  latestActive(): TaskRow | null {
    const row = this.db.prepare(`SELECT * FROM tasks WHERE status IN ('paused', 'awaiting_approval')
      ORDER BY updated_at DESC LIMIT 1`).get() as Record<string, unknown> | undefined;
    return row ? this.parse(row) : null;
  }

  markInterrupted(): number {
    const result = this.db.prepare(`UPDATE tasks SET status = 'paused',
      error = 'interrupted by restart; ask the owner to continue', updated_at = ?
      WHERE status IN ('running', 'awaiting_approval')`).run(new Date().toISOString());
    return Number(result.changes);
  }

  recordTrajectory(input: { taskId: number; channel: string; question: string; title: string; plan: string[];
    actions: string[]; strategies: number[]; outcome: string; reply: string }): number {
    const result = this.db.prepare(`INSERT INTO trajectories(task_id, channel, question, title, plan, actions, strategies, outcome, reply, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(input.taskId, String(input.channel).slice(0, 20), String(input.question).slice(0, LIMITS.question),
        String(input.title).slice(0, LIMITS.title), JSON.stringify(input.plan.slice(0, 6)), JSON.stringify(input.actions.slice(0, MAX_ACTIONS)),
        JSON.stringify(input.strategies.slice(0, 20)), String(input.outcome).slice(0, 20), String(input.reply).slice(0, LIMITS.reply),
        new Date().toISOString());
    return Number(result.lastInsertRowid);
  }

  listTrajectories(limit = 50): TrajectoryRow[] {
    const rows = this.db.prepare("SELECT * FROM trajectories ORDER BY id DESC LIMIT ?").all(Math.max(1, Math.floor(limit))) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const list = (raw: unknown): string[] => { try { const parsed: unknown = JSON.parse(String(raw ?? "[]")); return Array.isArray(parsed) ? parsed.map(String) : []; } catch { return []; } };
      const nums = (raw: unknown): number[] => { try { const parsed: unknown = JSON.parse(String(raw ?? "[]")); return Array.isArray(parsed) ? parsed.map(Number).filter(Number.isSafeInteger) : []; } catch { return []; } };
      return { id: Number(row.id), taskId: Number(row.task_id), channel: String(row.channel), question: String(row.question),
        title: String(row.title), plan: list(row.plan), actions: list(row.actions), strategies: nums(row.strategies),
        outcome: String(row.outcome), reply: String(row.reply), created_at: String(row.created_at) };
    });
  }

  list(limit = 20): TaskRow[] {
    const rows = this.db.prepare("SELECT * FROM tasks ORDER BY id DESC LIMIT ?").all(Math.max(1, Math.floor(limit))) as Array<Record<string, unknown>>;
    return rows.map((row) => this.parse(row));
  }

  close(): void { if (!this.closed) { this.closed = true; this.db.close(); } }
}
