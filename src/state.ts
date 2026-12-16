import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type RunStatus = 'accepted' | 'running' | 'done' | 'failed' | 'skipped';

export interface RunRow {
  run_id: string;
  agent_id: string;
  issue_id: string;
  diverge_agent: string;
  status: RunStatus;
  detail: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Durable idempotency. A runId is the unit Paperclip retries, so the first
 * claim wins and every repeat POST answers 2xx without starting a second
 * Diverge run.
 */
export class StateStore {
  #db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec('PRAGMA journal_mode = WAL;');
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        run_id        TEXT PRIMARY KEY,
        agent_id      TEXT NOT NULL,
        issue_id      TEXT NOT NULL,
        diverge_agent TEXT NOT NULL,
        status        TEXT NOT NULL,
        detail        TEXT,
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );
    `);
    // Comments the bridge itself wrote. A comment on an assigned issue wakes the
    // assignee, so without this a report would wake the agent that made it.
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS own_comments (
        comment_id TEXT PRIMARY KEY,
        run_id     TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    // Issues already reported. Several wakes can arrive for one task; only the
    // first may write the result.
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS reported_issues (
        issue_id   TEXT PRIMARY KEY,
        status     TEXT NOT NULL,
        run_id     TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  }

  markIssueReported(issueId: string, status: string, runId: string): void {
    const stmt = this.#db.prepare(
      'INSERT OR REPLACE INTO reported_issues (issue_id, status, run_id, created_at) VALUES (?, ?, ?, ?)',
    );
    stmt.run(issueId, status, runId, new Date().toISOString());
  }

  /**
   * Claim an issue before any work starts. Wakes arrive in bursts (assignment
   * plus the adapter's own notes), and only the first may run Diverge and
   * report; every later one is dropped. Returns false when already claimed.
   */
  claimIssue(issueId: string, runId: string): boolean {
    const stmt = this.#db.prepare(
      'INSERT OR IGNORE INTO reported_issues (issue_id, status, run_id, created_at) VALUES (?, ?, ?, ?)',
    );
    const result = stmt.run(issueId, 'claimed', runId, new Date().toISOString());
    return Number(result.changes) === 1;
  }

  isIssueReported(issueId: string): boolean {
    const stmt = this.#db.prepare('SELECT 1 AS hit FROM reported_issues WHERE issue_id = ?');
    return stmt.get(issueId) !== undefined;
  }

  rememberOwnComment(commentId: string, runId: string): void {
    const stmt = this.#db.prepare(
      'INSERT OR IGNORE INTO own_comments (comment_id, run_id, created_at) VALUES (?, ?, ?)',
    );
    stmt.run(commentId, runId, new Date().toISOString());
  }

  isOwnComment(commentId: string): boolean {
    const stmt = this.#db.prepare('SELECT 1 AS hit FROM own_comments WHERE comment_id = ?');
    return stmt.get(commentId) !== undefined;
  }

  /** Failed runs for one issue inside a window, used as a loop breaker. */
  recentFailureCount(issueId: string, windowMs: number): number {
    const since = new Date(Date.now() - windowMs).toISOString();
    const stmt = this.#db.prepare(
      "SELECT COUNT(*) AS n FROM runs WHERE issue_id = ? AND status = 'failed' AND updated_at >= ?",
    );
    const row = stmt.get(issueId, since) as { n: number } | undefined;
    return row ? Number(row.n) : 0;
  }

  /** Returns true when this call created the row (i.e. the run is new). */
  claim(runId: string, agentId: string, issueId: string, divergeAgent: string): boolean {
    const now = new Date().toISOString();
    const stmt = this.#db.prepare(`
      INSERT OR IGNORE INTO runs
        (run_id, agent_id, issue_id, diverge_agent, status, detail, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'accepted', NULL, ?, ?)
    `);
    const result = stmt.run(runId, agentId, issueId, divergeAgent, now, now);
    return Number(result.changes) === 1;
  }

  mark(runId: string, status: RunStatus, detail?: string): void {
    const stmt = this.#db.prepare(
      'UPDATE runs SET status = ?, detail = ?, updated_at = ? WHERE run_id = ?',
    );
    stmt.run(status, detail ?? null, new Date().toISOString(), runId);
  }

  get(runId: string): RunRow | undefined {
    const stmt = this.#db.prepare('SELECT * FROM runs WHERE run_id = ?');
    return stmt.get(runId) as RunRow | undefined;
  }

  /** Runs left in a non-terminal state, i.e. interrupted by a restart. */
  unfinished(): RunRow[] {
    const stmt = this.#db.prepare(
      "SELECT * FROM runs WHERE status IN ('accepted', 'running') ORDER BY created_at",
    );
    return stmt.all() as RunRow[];
  }

  counts(): Record<string, number> {
    const stmt = this.#db.prepare('SELECT status, COUNT(*) AS n FROM runs GROUP BY status');
    const out: Record<string, number> = {};
    for (const row of stmt.all() as Array<{ status: string; n: number }>) {
      out[row.status] = row.n;
    }
    return out;
  }

  close(): void {
    this.#db.close();
  }
}
