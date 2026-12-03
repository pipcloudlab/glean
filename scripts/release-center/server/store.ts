import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import type { Audit } from "../shared.ts";
import { redact } from "./errors.ts";

export class Store {
  db: DatabaseSync;
  constructor(
    path: string,
    private secrets: string[] = [],
  ) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS cloud_plans (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cloud_requests (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, active INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS one_cloud_active ON cloud_requests(active) WHERE active=1;
      CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, taskId TEXT, at TEXT NOT NULL, event TEXT NOT NULL, detail TEXT NOT NULL);`);
  }
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  audit(taskId: string | null, event: string, detail: string) {
    const safe = redact(detail, this.secrets);
    const excerpt =
      safe.length > 100_000
        ? `${safe.slice(0, 50_000)}\n[日志已截断；保留首尾各 50,000 字符，完整日志见 GitHub]\n${safe.slice(-50_000)}`
        : safe;
    this.db
      .prepare("INSERT INTO audit(taskId,at,event,detail) VALUES(?,?,?,?)")
      .run(taskId, new Date().toISOString(), event, excerpt);
  }
  audits(taskId?: string): Audit[] {
    return (taskId
      ? this.db
          .prepare(
            "SELECT * FROM (SELECT * FROM audit WHERE taskId=? ORDER BY seq DESC LIMIT 500) ORDER BY seq",
          )
          .all(taskId)
      : this.db
          .prepare("SELECT * FROM audit ORDER BY seq DESC LIMIT 500")
          .all()) as unknown as Audit[];
  }
  since(seq: number): Audit[] {
    return this.db
      .prepare("SELECT * FROM audit WHERE seq>? ORDER BY seq DESC LIMIT 500")
      .all(seq) as unknown as Audit[];
  }
  close() {
    this.db.close();
  }
}
