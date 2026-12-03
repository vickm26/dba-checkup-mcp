import oracledb from "oracledb";
import type { OracleConnection } from "../config.js";

const SELECT_ONLY = /^\s*(select|with)\b/i;
/** Errors that mean "this login can't see that view here" (not granted, or not offered, as on Autonomous Database). */
const NOT_VISIBLE = /\bORA-(00942|01031|02030|04043)\b/;

/**
 * The only way this server talks to Oracle. Three layers keep it read-only:
 * the monitoring login has no write privileges (see sql/create_monitor_role.oracle.sql),
 * only SELECT statements are accepted here, and each one runs inside SET TRANSACTION READ ONLY.
 * Oracle commits DDL implicitly, so the read-only transaction alone could not stop a CREATE or DROP;
 * the first two layers do. A round-trip timeout stops anything that runs long.
 */
export class OracleSource {
  private pool?: Promise<oracledb.Pool>;

  constructor(private readonly conn: OracleConnection, private readonly timeoutMs: number) {}

  private getPool(): Promise<oracledb.Pool> {
    this.pool ??= oracledb.createPool({
      user: this.conn.user,
      password: this.conn.password,
      connectString: this.conn.connectString,
      poolMin: 0,
      poolMax: 2,
      poolIncrement: 1,
      poolTimeout: 60,
      driverName: "dba-checkup-mcp",
    });
    return this.pool;
  }

  async query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, binds: Record<string, unknown> = {}): Promise<T[]> {
    if (!SELECT_ONLY.test(sql)) throw new Error("Only SELECT statements can run through this connection.");
    const conn = await (await this.getPool()).getConnection();
    try {
      conn.callTimeout = this.timeoutMs;
      conn.module = "dba-checkup-mcp";
      await conn.execute("SET TRANSACTION READ ONLY");
      const res = await conn.execute<Record<string, unknown>>(sql, binds as oracledb.BindParameters, { outFormat: oracledb.OUT_FORMAT_OBJECT });
      await conn.commit(); // ends the read-only transaction
      return (res.rows ?? []).map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toLowerCase(), v]))) as T[];
    } catch (err) {
      await conn.rollback().catch(() => undefined);
      throw err;
    } finally {
      await conn.close().catch(() => undefined);
    }
  }

  /** Like query(), but returns null when the view isn't visible to this login, so one missing view doesn't sink a whole check. */
  async optional<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, binds: Record<string, unknown> = {}): Promise<T[] | null> {
    try {
      return await this.query<T>(sql, binds);
    } catch (err) {
      if (NOT_VISIBLE.test(err instanceof Error ? err.message : String(err))) return null;
      throw err;
    }
  }

  async close(): Promise<void> {
    if (this.pool) await (await this.pool).close(0);
  }
}
