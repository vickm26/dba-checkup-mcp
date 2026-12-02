import pg from "pg";
import type { Config } from "../config.js";

/**
 * The only way this server talks to PostgreSQL. Every statement runs inside a
 * READ ONLY transaction on a session that also defaults to read-only, with a
 * statement timeout, so even a mistake in a check cannot change data or run long.
 */
export class PostgresSource {
  private pool: pg.Pool;

  constructor(cfg: Pick<Config, "connectionString" | "statementTimeoutMs">) {
    this.pool = new pg.Pool({
      connectionString: cfg.connectionString,
      max: 2,
      application_name: "dba-checkup-mcp",
      statement_timeout: cfg.statementTimeoutMs,
      query_timeout: cfg.statementTimeoutMs + 2_000,
      connectionTimeoutMillis: 10_000,
      options: "-c default_transaction_read_only=on",
    });
  }

  async query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      const res = await client.query(sql, params);
      await client.query("COMMIT");
      return res.rows as T[];
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async hasExtension(name: string): Promise<boolean> {
    const rows = await this.query("SELECT 1 FROM pg_extension WHERE extname = $1", [name]);
    return rows.length > 0;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
