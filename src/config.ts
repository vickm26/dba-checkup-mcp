import os from "node:os";
import path from "node:path";

export type QueryTextMode = "masked" | "full" | "off";
export type EngineKind = "postgres" | "oracle";

export interface Thresholds {
  /** A running statement older than this is a warning (seconds). */
  longQuerySeconds: number;
  /** ...and older than this is critical. */
  veryLongQuerySeconds: number;
  /** A session idle inside an open transaction longer than this is a warning. */
  idleInTransactionSeconds: number;
  /** Connection use above these fractions of max_connections (Oracle: the sessions and processes limits). */
  connectionsWarnPct: number;
  connectionsCriticalPct: number;
  /** Transaction ID age (PostgreSQL wraparound risk). Postgres stops accepting writes near 2.1 billion. */
  xidAgeWarn: number;
  xidAgeCritical: number;
  /** Tablespace and fast recovery area use (Oracle). */
  spaceWarnPct: number;
  spaceCriticalPct: number;
}

export interface OracleConnection {
  user?: string;
  password?: string;
  /** Easy Connect (host:port/service), a TNS alias, or a full connect descriptor. */
  connectString: string;
}

export interface Config {
  engine: EngineKind;
  /** PostgreSQL connection string, from the environment only; it never passes through the AI. */
  connectionString?: string;
  /** Oracle login, from the environment only. */
  oracle?: OracleConnection;
  statementTimeoutMs: number;
  maxRows: number;
  queryText: QueryTextMode;
  allowExplain: boolean;
  auditLog: string | null;
  thresholds: Thresholds;
}

const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" && !Number.isNaN(Number(v)) ? Number(v) : d);

/** oracle://user:password@host:1521/SERVICE  ->  { user, password, connectString: "host:1521/SERVICE" } */
export function parseOracleUrl(url: string): OracleConnection {
  const u = new URL(url);
  if (!u.hostname) throw new Error("An Oracle URL needs a host: oracle://user:password@host:1521/SERVICE_NAME");
  const service = decodeURIComponent(u.pathname.replace(/^\//, ""));
  return {
    user: u.username ? decodeURIComponent(u.username) : undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    connectString: `${u.hostname}:${u.port || "1521"}${service ? "/" + service : ""}`,
  };
}

function connection(env: NodeJS.ProcessEnv): Pick<Config, "engine" | "connectionString" | "oracle"> {
  const url = env.DBA_CHECKUP_DATABASE_URL || env.DATABASE_URL || undefined;
  if (env.DBA_CHECKUP_ORACLE_CONNECT_STRING)
    return {
      engine: "oracle",
      oracle: { user: env.DBA_CHECKUP_ORACLE_USER, password: env.DBA_CHECKUP_ORACLE_PASSWORD, connectString: env.DBA_CHECKUP_ORACLE_CONNECT_STRING },
    };
  if (url && /^oracle:\/\//i.test(url)) return { engine: "oracle", oracle: parseOracleUrl(url) };
  return { engine: "postgres", connectionString: url };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const mode = (env.DBA_CHECKUP_QUERY_TEXT ?? "masked").toLowerCase();
  const audit = env.DBA_CHECKUP_AUDIT_LOG;
  return {
    ...connection(env),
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
      spaceWarnPct: num(env.DBA_CHECKUP_SPACE_WARN_PCT, 85),
      spaceCriticalPct: num(env.DBA_CHECKUP_SPACE_CRITICAL_PCT, 95),
    },
  };
}

/** Why the configured connection can't be used, or null when it looks complete. */
export function missingConnection(cfg: Config, env: NodeJS.ProcessEnv = process.env): string | null {
  if (cfg.engine === "oracle")
    return cfg.oracle?.user && cfg.oracle.connectString
      ? null
      : "set DBA_CHECKUP_DATABASE_URL=oracle://user:password@host:1521/SERVICE (or DBA_CHECKUP_ORACLE_CONNECT_STRING, DBA_CHECKUP_ORACLE_USER and DBA_CHECKUP_ORACLE_PASSWORD) to a read-only monitoring login.";
  return cfg.connectionString || env.PGHOST || env.PGDATABASE
    ? null
    : "set DBA_CHECKUP_DATABASE_URL (or the PG* variables) to a read-only monitoring login.";
}
