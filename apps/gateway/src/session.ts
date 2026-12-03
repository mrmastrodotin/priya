export type Turn = { role: "user" | "assistant"; content: string };

/** Working memory: one conversation's recent turns, trimmed to `maxTurns` messages. */
export class Session {
  turns: Turn[] = [];
  constructor(private maxTurns: number) {}

  push(role: "user" | "assistant", content: string): void {
    this.turns.push({ role, content });
    if (this.turns.length > this.maxTurns) {
      this.turns.splice(0, this.turns.length - this.maxTurns);
    }
  }

  recent(): Turn[] {
    return this.turns.slice();
  }

  reset(): void {
    this.turns = [];
  }
}

/** Sessions live and die with their WebSocket connection (Phase 1 scope). */
export class SessionManager {
  private map = new WeakMap<object, Session>();
  constructor(private maxTurns: number) {}

  for(client: object): Session {
    let s = this.map.get(client);
    if (!s) {
      s = new Session(this.maxTurns);
      this.map.set(client, s);
    }
    return s;
  }
}
