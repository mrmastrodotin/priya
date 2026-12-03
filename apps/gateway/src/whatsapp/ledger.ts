import { mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const LEDGER_TTL_MS = 30 * 24 * 60 * 60_000;
export const LEDGER_MAX_ROWS = 20_000;
const validId = (value: string): boolean => /^[A-Za-z0-9_-]{1,160}$/.test(value);

/** Isolated transport journal, never conversation memory. Claims are at-most-once:
 * an interrupted inference/send is ambiguous and is NOT retried after restart.
 * IDs expire after 30 days or the newest 20,000 rows; older replays can be accepted.
 * Message bodies, QR codes, phone numbers and media paths are never stored here.
 */
export class WhatsAppLedger {
  private readonly db: DatabaseSync;
  private closed = false;
  constructor(filePath: string, private readonly now: () => number = Date.now,
    private readonly ttlMs = LEDGER_TTL_MS, private readonly maxRows = LEDGER_MAX_ROWS) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || !Number.isSafeInteger(maxRows) || maxRows < 1) {
      throw new Error("Invalid WhatsApp journal bounds");
    }
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(filePath);
    try {
      this.db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;
        PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS transport_ids (
          id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 1 AND 160),
          kind TEXT NOT NULL CHECK(kind IN ('inbound','outbound')),
          state TEXT NOT NULL CHECK(state IN ('claimed','complete','ambiguous','dropped')),
          created_ms INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS transport_age ON transport_ids(created_ms);`);
      chmodSync(filePath, 0o600);
      // A process crash anywhere between claim and completion must never replay work.
      this.db.prepare("UPDATE transport_ids SET state='ambiguous' WHERE state='claimed'").run();
      this.prune();
    } catch (error) { this.db.close(); throw error; }
  }
  private assertId(id: string): void {
    if (!validId(id)) throw new Error("Invalid WhatsApp transport ID");
    if (this.closed) throw new Error("WhatsApp journal is closed");
  }
  prune(): void {
    if (this.closed) return;
    this.db.prepare("DELETE FROM transport_ids WHERE created_ms < ?").run(this.now() - this.ttlMs);
    this.db.prepare(`DELETE FROM transport_ids WHERE id IN
      (SELECT id FROM transport_ids ORDER BY created_ms DESC, rowid DESC LIMIT -1 OFFSET ?)`).run(this.maxRows);
  }
  claim(id: string, kind: "inbound" | "outbound"): boolean {
    this.assertId(id);
    this.prune();
    const inserted = this.db.prepare("INSERT OR IGNORE INTO transport_ids(id,kind,state,created_ms) VALUES(?,?,'claimed',?)")
      .run(id, kind, this.now()).changes > 0;
    this.prune();
    return inserted;
  }
  has(id: string): boolean {
    if (!validId(id) || this.closed) return false;
    return !!this.db.prepare("SELECT 1 FROM transport_ids WHERE id=? AND created_ms>=?").get(id, this.now() - this.ttlMs);
  }
  finish(id: string, state: "complete" | "ambiguous" | "dropped"): void {
    this.assertId(id);
    this.db.prepare("UPDATE transport_ids SET state=? WHERE id=?").run(state, id);
  }
  outboundIds(): string[] {
    this.prune();
    return (this.db.prepare("SELECT id FROM transport_ids WHERE kind='outbound'").all() as { id: string }[])
      .map((row) => row.id);
  }
  state(id: string): string | undefined {
    this.assertId(id);
    return (this.db.prepare("SELECT state FROM transport_ids WHERE id=?").get(id) as { state: string } | undefined)?.state;
  }
  close(): void { if (!this.closed) { this.closed = true; this.db.close(); } }
}
