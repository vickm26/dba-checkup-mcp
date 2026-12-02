import os from "node:os";
import path from "node:path";

export type QueryTextMode = "masked" | "full" | "off";

export interface Thresholds {
  /** A running statement older than this is a warning (seconds). */
  longQuerySeconds: number;
  /** ...and older than this is critical. */
  veryLongQuerySeconds: number;
  /** A session idle inside an open transaction longer than this is a warning. */
  idleInTransactionSeconds: number;
  /** Connection use above these fractions of max_connections. */
  connectionsWarnPct: number;
  connectionsCriticalPct: number;
  /** Transaction ID age (wraparound risk). Postgres stops accepting writes near 2.1 billion. */
  xidAgeWarn: number;
  xidAgeCritical: number;
}

export interface Config {
  /** Connection string from the environment only; it never passes through the AI. */
  connectionString?: string;
  statementTimeoutMs: number;
  maxRows: number;
  queryText: QueryTextMode;
  allowExplain: boolean;
  auditLog: string | null;
  thresholds: Thresholds;
}

const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" && !Number.isNaN(Number(v)) ? Number(v) : d);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const mode = (env.DBA_CHECKUP_QUERY_TEXT ?? "masked").toLowerCase();
  const audit = env.DBA_CHECKUP_AUDIT_LOG;
  return {
    connectionString: env.DBA_CHECKUP_DATABASE_URL || env.DATABASE_URL || undefined,
    statementTimeoutMs: num(env.DBA_CHECKUP_TIMEOUT_MS, 10_000),
    maxRows: Math.min(num(env.DBA_CHECKUP_MAX_ROWS, 25), 200),
    queryText: mode === "full" || mode === "off" ? mode : "masked",
    allowExplain: ["1", "true", "yes"].includes((env.DBA_CHECKUP_ALLOW_EXPLAIN ?? "").toLowerCase()),
    auditLog: audit === "off" ? null : audit || path.join(os.homedir(), ".dba-checkup-mcp", "audit.jsonl"),
    thresholds: {
      longQuerySeconds: num(env.DBA_CHECKUP_LONG_QUERY_SECONDS, 300),
      veryLongQuerySeconds: num(env.DBA_CHECKUP_VERY_LONG_QUERY_SECONDS, 1800),
      idleInTransactionSeconds: num(env.DBA_CHECKUP_IDLE_IN_TX_SECONDS, 300),
      connectionsWarnPct: num(env.DBA_CHECKUP_CONNECTIONS_WARN_PCT, 80),
      connectionsCriticalPct: num(env.DBA_CHECKUP_CONNECTIONS_CRITICAL_PCT, 95),
      xidAgeWarn: num(env.DBA_CHECKUP_XID_AGE_WARN, 1_000_000_000),
      xidAgeCritical: num(env.DBA_CHECKUP_XID_AGE_CRITICAL, 1_500_000_000),
    },
  };
}
