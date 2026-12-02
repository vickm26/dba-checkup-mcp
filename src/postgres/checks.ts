import type { Config } from "../config.js";
import { showQuery } from "../mask.js";
import type { CheckResult, Finding } from "../types.js";
import type { PostgresSource } from "./source.js";

export interface CheckContext {
  db: PostgresSource;
  cfg: Config;
}

export interface Check {
  id: string;
  title: string;
  description: string;
  run(ctx: CheckContext): Promise<CheckResult>;
}

const n = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
const plural = (k: number, word: string) => `${k} ${word}${k === 1 ? "" : "s"}`;
const mins = (s: number) => (s >= 3600 ? `${(s / 3600).toFixed(1)} h` : s >= 60 ? `${Math.round(s / 60)} min` : `${s} s`);

// ---------------------------------------------------------------- overview
export const overview: Check = {
  id: "overview",
  title: "Server overview",
  description: "Version, uptime, connection use against max_connections, cache hit ratio, database sizes, and whether this login is safe (not a superuser).",
  async run({ db, cfg }) {
    const [s] = await db.query(`
      SELECT version() AS version,
             (now() - pg_postmaster_start_time())::text AS uptime,
             (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend')::int AS connections,
             current_setting('max_connections')::int AS max_connections,
             (SELECT round(100.0 * sum(blks_hit) / nullif(sum(blks_hit) + sum(blks_read), 0), 2) FROM pg_stat_database)::float AS cache_hit_pct,
             (SELECT sum(blks_hit) + sum(blks_read) FROM pg_stat_database)::float AS block_requests,
             current_user AS login,
             (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS is_superuser,
             pg_is_in_recovery() AS is_standby,
             current_setting('transaction_read_only') AS read_only`);
    const dbs = await db.query(
      `SELECT datname AS database, pg_size_pretty(pg_database_size(datname)) AS size, pg_database_size(datname)::float AS bytes
         FROM pg_database WHERE datallowconn ORDER BY 3 DESC LIMIT $1`, [cfg.maxRows]);
    const findings: Finding[] = [];
    const pct = (100 * n(s.connections)) / Math.max(1, n(s.max_connections));
    if (pct >= cfg.thresholds.connectionsCriticalPct)
      findings.push({ severity: "critical", message: `Connections are at ${pct.toFixed(0)}% of max_connections (${s.connections}/${s.max_connections}); new logins will soon be refused.` });
    else if (pct >= cfg.thresholds.connectionsWarnPct)
      findings.push({ severity: "warning", message: `Connections are at ${pct.toFixed(0)}% of max_connections (${s.connections}/${s.max_connections}); consider a connection pooler.` });
    if (n(s.block_requests) > 100_000 && n(s.cache_hit_pct) < 95)
      findings.push({ severity: "warning", message: `Cache hit ratio is ${s.cache_hit_pct}%; most busy OLTP databases sit above 99%. shared_buffers or memory may be too small for the working set.` });
    if (s.is_superuser)
      findings.push({ severity: "warning", message: `This tool is logged in as superuser "${s.login}". Use a monitoring login with pg_monitor instead (see sql/create_monitor_role.postgres.sql).` });
    if (s.read_only !== "on")
      findings.push({ severity: "critical", message: "The session is not read-only; this should never happen. Stop and check the connection settings." });
    if (!findings.length) findings.push({ severity: "ok", message: `${plural(n(s.connections), "connection")} of ${s.max_connections}; cache hit ratio ${s.cache_hit_pct ?? "n/a"}%.` });
    return {
      id: this.id, title: this.title,
      summary: `${String(s.version).split(" on ")[0]}, up ${String(s.uptime).split(".")[0]}${s.is_standby ? " (standby)" : ""}; ${plural(dbs.length, "database")}.`,
      findings,
      rows: [{ ...s, version: String(s.version).split(",")[0] }, ...dbs],
    };
  },
};

// ---------------------------------------------------------------- active sessions
export const activeSessions: Check = {
  id: "active_sessions",
  title: "Active sessions and long-running work",
  description: "Sessions doing work right now, longest first, with what they are waiting on. Flags long-running statements and sessions idle inside an open transaction (they hold locks and block vacuum).",
  async run({ db, cfg }) {
    const rows = await db.query(`
      SELECT pid, usename AS login, datname AS database, application_name AS app, client_addr::text AS client,
             state, wait_event_type, wait_event,
             extract(epoch FROM now() - xact_start)::int AS transaction_seconds,
             extract(epoch FROM now() - query_start)::int AS statement_seconds,
             query
        FROM pg_stat_activity
       WHERE pid <> pg_backend_pid() AND backend_type = 'client backend' AND state <> 'idle'
       ORDER BY coalesce(xact_start, query_start) NULLS LAST
       LIMIT $1`, [cfg.maxRows]);
    const t = cfg.thresholds;
    const findings: Finding[] = [];
    for (const r of rows) {
      const stmt = n(r.statement_seconds), tx = n(r.transaction_seconds);
      if (r.state === "active" && stmt >= t.veryLongQuerySeconds)
        findings.push({ severity: "critical", message: `pid ${r.pid} (${r.login}) has run one statement for ${mins(stmt)}.` });
      else if (r.state === "active" && stmt >= t.longQuerySeconds)
        findings.push({ severity: "warning", message: `pid ${r.pid} (${r.login}) has run one statement for ${mins(stmt)}.` });
      if (String(r.state).startsWith("idle in transaction") && tx >= t.idleInTransactionSeconds)
        findings.push({ severity: "warning", message: `pid ${r.pid} (${r.login}, ${r.app || "no app name"}) has sat idle inside an open transaction for ${mins(tx)}; it holds its locks and keeps vacuum from cleaning up.` });
    }
    if (!findings.length) findings.push({ severity: "ok", message: rows.length ? `${plural(rows.length, "session")} working; none past the thresholds.` : "No sessions doing work right now." });
    return {
      id: this.id, title: this.title, summary: `${plural(rows.length, "non-idle session")}.`, findings,
      rows: rows.map((r) => ({ ...r, query: showQuery(r.query, cfg.queryText) })),
    };
  },
};

// ---------------------------------------------------------------- blocking
export const blockingLocks: Check = {
  id: "blocking_locks",
  title: "Blocking locks",
  description: "Who is blocking whom right now: each waiting session, the session blocking it, and how long it has waited. Names the root blockers.",
  async run({ db, cfg }) {
    const rows = await db.query(`
      SELECT w.pid AS waiting_pid, w.usename AS waiting_login,
             extract(epoch FROM now() - w.query_start)::int AS waiting_seconds, w.query AS waiting_query,
             b.pid AS blocking_pid, b.usename AS blocking_login, b.application_name AS blocking_app, b.state AS blocking_state,
             extract(epoch FROM now() - b.xact_start)::int AS blocking_transaction_seconds, b.query AS blocking_query,
             cardinality(pg_blocking_pids(b.pid)) = 0 AS blocking_is_root
        FROM pg_stat_activity w
        CROSS JOIN LATERAL unnest(pg_blocking_pids(w.pid)) AS x(pid)
        JOIN pg_stat_activity b ON b.pid = x.pid
       ORDER BY waiting_seconds DESC NULLS LAST
       LIMIT $1`, [cfg.maxRows]);
    const findings: Finding[] = [];
    const roots = new Map<number, { count: number; row: Record<string, unknown> }>();
    for (const r of rows) {
      if (!r.blocking_is_root) continue;
      const k = n(r.blocking_pid);
      const cur = roots.get(k) ?? { count: 0, row: r };
      cur.count++;
      roots.set(k, cur);
    }
    for (const [pid, { count, row }] of roots) {
      const worst = Math.max(...rows.filter((r) => n(r.blocking_pid) === pid).map((r) => n(r.waiting_seconds)));
      findings.push({
        severity: worst >= cfg.thresholds.longQuerySeconds ? "critical" : "warning",
        message: `pid ${pid} (${row.blocking_login}, ${row.blocking_app || "no app name"}, state "${row.blocking_state}") is blocking ${plural(count, "session")}; the longest has waited ${mins(worst)}.`,
      });
    }
    if (!rows.length) findings.push({ severity: "ok", message: "No session is waiting on another session's lock." });
    return {
      id: this.id, title: this.title, summary: rows.length ? `${plural(rows.length, "blocked session")}, ${plural(roots.size, "root blocker")}.` : "No blocking.", findings,
      rows: rows.map((r) => ({ ...r, waiting_query: showQuery(r.waiting_query, cfg.queryText), blocking_query: showQuery(r.blocking_query, cfg.queryText) })),
    };
  },
};

// ---------------------------------------------------------------- top queries
export const topQueries: Check = {
  id: "top_queries",
  title: "Top statements by total time",
  description: "The statements using the most database time since statistics were last reset (needs the pg_stat_statements extension).",
  async run({ db, cfg }) {
    if (!(await db.hasExtension("pg_stat_statements")))
      return {
        id: this.id, title: this.title, summary: "pg_stat_statements is not installed in this database.",
        findings: [{ severity: "info", message: "Install pg_stat_statements to see which statements use the most time: add it to shared_preload_libraries, restart, then CREATE EXTENSION pg_stat_statements; in this database." }],
        rows: [],
      };
    const rows = await db.query(`
      SELECT queryid::text AS query_id, calls, round(total_exec_time::numeric, 1)::float AS total_ms,
             round(mean_exec_time::numeric, 2)::float AS mean_ms, rows,
             round(100.0 * shared_blks_hit / nullif(shared_blks_hit + shared_blks_read, 0), 1)::float AS cache_hit_pct,
             round((100.0 * total_exec_time / nullif(sum(total_exec_time) OVER (), 0))::numeric, 1)::float AS pct_of_total,
             query
        FROM pg_stat_statements
       ORDER BY total_exec_time DESC
       LIMIT $1`, [cfg.maxRows]);
    const findings: Finding[] = [];
    const top = rows[0];
    if (top && n(top.pct_of_total) >= 40)
      findings.push({ severity: "info", message: `One statement (query_id ${top.query_id}) accounts for ${top.pct_of_total}% of all statement time; tuning it is the biggest single win.` });
    for (const r of rows.slice(0, 5))
      if (n(r.calls) >= 100 && n(r.cache_hit_pct) < 90 && r.cache_hit_pct !== null)
        findings.push({ severity: "warning", message: `query_id ${r.query_id} reads most of its blocks from disk (${r.cache_hit_pct}% cache hit over ${r.calls} calls); check its plan and indexes.` });
    if (!findings.length) findings.push({ severity: "ok", message: rows.length ? "No single statement dominates." : "No statement statistics yet." });
    return {
      id: this.id, title: this.title, summary: `Top ${plural(rows.length, "statement")} by total execution time.`, findings,
      rows: rows.map((r) => ({ ...r, query: showQuery(r.query, cfg.queryText) })),
    };
  },
};

// ---------------------------------------------------------------- storage
export const storage: Check = {
  id: "storage",
  title: "Storage: biggest tables",
  description: "The largest tables and materialized views, including their indexes and TOAST data.",
  async run({ db, cfg }) {
    const rows = await db.query(`
      SELECT n.nspname AS schema, c.relname AS name,
             CASE c.relkind WHEN 'r' THEN 'table' WHEN 'm' THEN 'materialized view' WHEN 'p' THEN 'partitioned table' END AS kind,
             pg_size_pretty(pg_total_relation_size(c.oid)) AS total_size,
             pg_size_pretty(pg_indexes_size(c.oid)) AS index_size,
             pg_total_relation_size(c.oid)::float AS total_bytes,
             c.reltuples::bigint AS estimated_rows
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'm', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
       ORDER BY pg_total_relation_size(c.oid) DESC
       LIMIT $1`, [cfg.maxRows]);
    const total = rows.reduce((a, r) => a + n(r.total_bytes), 0);
    const findings: Finding[] = [];
    for (const r of rows.slice(0, 3))
      if (total > 0 && n(r.total_bytes) / total > 0.5 && n(r.total_bytes) > 1e9)
        findings.push({ severity: "info", message: `${r.schema}.${r.name} holds ${r.total_size}, over half of the space listed; it is the place to look first for archiving or partitioning.` });
    findings.push({ severity: "info", message: "Free disk space is not visible from SQL; check the volume that holds the data directory separately." });
    return { id: this.id, title: this.title, summary: `Largest ${plural(rows.length, "relation")} in this database.`, findings, rows };
  },
};

// ---------------------------------------------------------------- indexes
export const indexHealth: Check = {
  id: "index_health",
  title: "Index health",
  description: "Invalid indexes, indexes never used since statistics were reset, and large tables read mostly by full scans (a likely missing index).",
  async run({ db, cfg }) {
    const invalid = await db.query(`
      SELECT n.nspname AS schema, ci.relname AS index, ct.relname AS table
        FROM pg_index i JOIN pg_class ci ON ci.oid = i.indexrelid JOIN pg_class ct ON ct.oid = i.indrelid
        JOIN pg_namespace n ON n.oid = ci.relnamespace
       WHERE NOT i.indisvalid LIMIT $1`, [cfg.maxRows]);
    const unused = await db.query(`
      SELECT s.schemaname AS schema, s.relname AS table, s.indexrelname AS index, s.idx_scan AS scans,
             pg_size_pretty(pg_relation_size(s.indexrelid)) AS size, pg_relation_size(s.indexrelid)::float AS bytes
        FROM pg_stat_user_indexes s JOIN pg_index i ON i.indexrelid = s.indexrelid
       WHERE s.idx_scan = 0 AND NOT i.indisunique AND NOT i.indisprimary
       ORDER BY pg_relation_size(s.indexrelid) DESC LIMIT $1`, [cfg.maxRows]);
    const scans = await db.query(`
      SELECT schemaname AS schema, relname AS table, seq_scan, seq_tup_read, coalesce(idx_scan, 0) AS idx_scan,
             n_live_tup AS live_rows, (seq_tup_read / nullif(seq_scan, 0))::bigint AS avg_rows_per_full_scan
        FROM pg_stat_user_tables
       WHERE seq_scan > 0
       ORDER BY seq_tup_read DESC LIMIT $1`, [cfg.maxRows]);
    const [reset] = await db.query(`SELECT stats_reset::text AS stats_reset FROM pg_stat_database WHERE datname = current_database()`);
    const findings: Finding[] = [];
    for (const r of invalid)
      findings.push({ severity: "warning", message: `Index ${r.schema}.${r.index} on ${r.table} is invalid (often a failed CREATE INDEX CONCURRENTLY); it is maintained on every write but never used. Rebuild or drop it.` });
    for (const r of unused.filter((u) => n(u.bytes) >= 1_048_576).slice(0, 10))
      findings.push({ severity: "info", message: `Index ${r.schema}.${r.index} on ${r.table} (${r.size}) has not been used since statistics were reset; if that covers a full business cycle, it may be safe to drop.` });
    for (const r of scans)
      if (n(r.live_rows) >= 100_000 && n(r.seq_scan) >= 100 && n(r.avg_rows_per_full_scan) >= 50_000)
        findings.push({ severity: "warning", message: `${r.schema}.${r.table} (${n(r.live_rows).toLocaleString("en-US")} rows) has been read by ${n(r.seq_scan).toLocaleString("en-US")} full scans averaging ${n(r.avg_rows_per_full_scan).toLocaleString("en-US")} rows each; a query on it probably needs an index.` });
    if (!findings.length) findings.push({ severity: "ok", message: "No invalid indexes, large unused indexes or heavy full-scan tables." });
    return {
      id: this.id, title: this.title,
      summary: `${plural(invalid.length, "invalid index")}, ${plural(unused.length, "unused index")}; statistics since ${reset?.stats_reset ?? "the server started"}.`,
      findings,
      rows: [...invalid.map((r) => ({ issue: "invalid", ...r })), ...unused.map((r) => ({ issue: "unused", ...r })), ...scans.map((r) => ({ issue: "full scans", ...r }))],
      notes: ["Usage counters only cover the time since statistics were last reset; judge unused indexes over a full business cycle (month-end, quarter-end) before dropping anything."],
    };
  },
};

// ---------------------------------------------------------------- vacuum & wraparound
export const maintenance: Check = {
  id: "maintenance",
  title: "Vacuum, analyze and transaction ID age",
  description: "Whether autovacuum is on, tables with many dead rows, when each was last vacuumed and analyzed, and how close each database is to transaction ID wraparound.",
  async run({ db, cfg }) {
    const [settings] = await db.query(`SELECT current_setting('autovacuum') AS autovacuum, current_setting('autovacuum_freeze_max_age')::bigint AS freeze_max_age`);
    const tables = await db.query(`
      SELECT schemaname AS schema, relname AS table, n_live_tup AS live_rows, n_dead_tup AS dead_rows,
             round(100.0 * n_dead_tup / nullif(n_live_tup + n_dead_tup, 0), 1)::float AS dead_pct,
             greatest(last_vacuum, last_autovacuum)::text AS last_vacuum,
             greatest(last_analyze, last_autoanalyze)::text AS last_analyze
        FROM pg_stat_user_tables
       ORDER BY n_dead_tup DESC LIMIT $1`, [cfg.maxRows]);
    const xids = await db.query(`SELECT datname AS database, age(datfrozenxid)::bigint AS xid_age FROM pg_database WHERE datallowconn ORDER BY 2 DESC`);
    const t = cfg.thresholds;
    const findings: Finding[] = [];
    if (settings.autovacuum !== "on")
      findings.push({ severity: "critical", message: "autovacuum is turned off for the whole server; dead rows and transaction ID age will keep growing until it is turned back on." });
    for (const x of xids) {
      const age = n(x.xid_age);
      if (age >= t.xidAgeCritical)
        findings.push({ severity: "critical", message: `Database ${x.database} is at transaction ID age ${age.toLocaleString("en-US")}; PostgreSQL stops accepting writes near 2.1 billion. Plan an aggressive VACUUM (FREEZE) now.` });
      else if (age >= t.xidAgeWarn)
        findings.push({ severity: "warning", message: `Database ${x.database} is at transaction ID age ${age.toLocaleString("en-US")}; check why autovacuum is not freezing it (long transactions, disabled tables, or I/O limits).` });
    }
    for (const r of tables)
      if (n(r.dead_rows) >= 10_000 && n(r.dead_pct) >= 20)
        findings.push({ severity: "warning", message: `${r.schema}.${r.table} is ${r.dead_pct}% dead rows (${n(r.dead_rows).toLocaleString("en-US")}); last vacuum ${r.last_vacuum ?? "never"}.` });
    if (!findings.length) findings.push({ severity: "ok", message: "Autovacuum is on, no table is mostly dead rows, and transaction ID age is healthy." });
    return {
      id: this.id, title: this.title,
      summary: `autovacuum ${settings.autovacuum}; oldest transaction ID age ${n(xids[0]?.xid_age).toLocaleString("en-US")}.`,
      findings,
      rows: [...xids.map((x) => ({ kind: "database", ...x })), ...tables.map((r) => ({ kind: "table", ...r }))],
    };
  },
};

// ---------------------------------------------------------------- WAL archiving & replication
export const replicationBackup: Check = {
  id: "replication_backup",
  title: "WAL archiving and replication",
  description: "Whether WAL archiving is on and failing, replica lag, and replication slots that hold back WAL (a common cause of full disks).",
  async run({ db, cfg }) {
    const [arch] = await db.query(`
      SELECT current_setting('archive_mode') AS archive_mode, archived_count, failed_count,
             last_archived_time::text AS last_archived, last_failed_time::text AS last_failed, last_failed_wal
        FROM pg_stat_archiver`);
    const slots = await db.query(`
      SELECT slot_name, slot_type, active,
             pg_size_pretty(pg_wal_lsn_diff(CASE WHEN pg_is_in_recovery() THEN pg_last_wal_receive_lsn() ELSE pg_current_wal_lsn() END, restart_lsn)) AS retained_wal,
             pg_wal_lsn_diff(CASE WHEN pg_is_in_recovery() THEN pg_last_wal_receive_lsn() ELSE pg_current_wal_lsn() END, restart_lsn)::float AS retained_bytes
        FROM pg_replication_slots LIMIT $1`, [cfg.maxRows]);
    const replicas = await db.query(`
      SELECT application_name AS replica, client_addr::text AS client, state, sync_state,
             write_lag::text AS write_lag, replay_lag::text AS replay_lag
        FROM pg_stat_replication LIMIT $1`, [cfg.maxRows]);
    const findings: Finding[] = [];
    if (arch.archive_mode === "off")
      findings.push({ severity: "info", message: "WAL archiving is off, so point-in-time recovery depends entirely on your backup tool; confirm it separately." });
    else if (n(arch.failed_count) > 0 && (!arch.last_archived || (arch.last_failed && String(arch.last_failed) > String(arch.last_archived))))
      findings.push({ severity: "critical", message: `WAL archiving is failing (last failure ${arch.last_failed}, file ${arch.last_failed_wal}); WAL will pile up on disk and recent changes are not protected.` });
    for (const s of slots)
      if (!s.active && n(s.retained_bytes) >= 1e9)
        findings.push({ severity: "warning", message: `Replication slot ${s.slot_name} is inactive and holding back ${s.retained_wal} of WAL; drop it if its consumer is gone, or the disk will fill.` });
    if (!findings.length) findings.push({ severity: "ok", message: `Archiving ${arch.archive_mode === "off" ? "off" : "healthy"}; ${plural(replicas.length, "replica")}, ${plural(slots.length, "slot")}, none holding back WAL.` });
    return {
      id: this.id, title: this.title, summary: `archive_mode ${arch.archive_mode}; ${plural(replicas.length, "replica")}; ${plural(slots.length, "replication slot")}.`,
      findings,
      rows: [{ kind: "archiver", ...arch }, ...replicas.map((r) => ({ kind: "replica", ...r })), ...slots.map((s) => ({ kind: "slot", ...s }))],
      notes: ["Backups taken by external tools (pgBackRest, Barman, disk snapshots) are not visible from SQL; check those tools' own reports."],
    };
  },
};

export const ALL_CHECKS: Check[] = [overview, activeSessions, blockingLocks, topQueries, storage, indexHealth, maintenance, replicationBackup];
