import type { CheckDef } from "../engine.js";
import { showQuery } from "../mask.js";
import type { Finding } from "../types.js";
import { fmt, mins, n, plural } from "../util.js";
import type { OracleSource } from "./source.js";

/**
 * Oracle checks read only the v$ and dba_ views that come with every Oracle Database license.
 * They never touch AWR or ASH (DBA_HIST_*, V$ACTIVE_SESSION_HISTORY) or SQL Monitor views,
 * which need the extra-cost Diagnostics or Tuning Pack. That makes these checks a live,
 * point-in-time check-up: they see what is happening now and what is still cached, not history.
 */
export type Check = CheckDef<OracleSource>;

/** Schemas Oracle creates and maintains itself (SYS, SYSTEM, AUDSYS, ...) are left out of user-facing checks. */
const NOT_ORACLE = (col: string) => `${col} NOT IN (SELECT username FROM dba_users WHERE oracle_maintained = 'Y')`;
const OWN_MODULE = "dba-checkup-mcp";

const notVisible = (views: string[]) =>
  views.length ? [`Not visible to this login, so not checked: ${views.join(", ")}. On Autonomous Database some of these are managed by Oracle and hidden.`] : [];

// ---------------------------------------------------------------- overview
export const overview: Check = {
  id: "overview",
  title: "Server overview",
  description: "Oracle version, database role and open mode, uptime, session and process use against their limits, buffer cache hit ratio, and whether this login is safe (no DBA-level privileges).",
  async run({ db, cfg }) {
    const [s] = await db.query(`
      SELECT i.instance_name, i.host_name, i.version_full AS version, d.name AS database_name,
             SYS_CONTEXT('USERENV', 'CON_NAME') AS container, d.database_role, d.open_mode, d.log_mode,
             TO_CHAR(i.startup_time, 'YYYY-MM-DD HH24:MI:SS') AS started,
             ROUND((SYSDATE - i.startup_time) * 86400) AS uptime_seconds,
             SYS_CONTEXT('USERENV', 'SESSION_USER') AS login,
             (SELECT COUNT(*) FROM session_roles WHERE role IN ('DBA', 'PDB_DBA')) AS dba_roles,
             (SELECT COUNT(*) FROM session_privs
               WHERE privilege IN ('ALTER SYSTEM', 'ALTER DATABASE', 'DROP ANY TABLE', 'DELETE ANY TABLE', 'UPDATE ANY TABLE',
                                   'INSERT ANY TABLE', 'CREATE ANY TABLE', 'GRANT ANY PRIVILEGE', 'GRANT ANY ROLE')) AS power_privs
        FROM v$instance i CROSS JOIN v$database d`);
    const limits = await db.optional(`
      SELECT resource_name, current_utilization AS current_value, max_utilization AS peak_value, TRIM(limit_value) AS limit_value
        FROM v$resource_limit WHERE resource_name IN ('sessions', 'processes') ORDER BY resource_name`);
    const cache = await db.optional(`
      SELECT SUM(CASE WHEN name = 'physical reads cache' THEN value ELSE 0 END) AS physical_reads,
             SUM(CASE WHEN name IN ('db block gets from cache', 'consistent gets from cache') THEN value ELSE 0 END) AS logical_reads
        FROM v$sysstat WHERE name IN ('physical reads cache', 'db block gets from cache', 'consistent gets from cache')`);
    const findings: Finding[] = [];
    const t = cfg.thresholds;
    for (const l of limits ?? []) {
      const limit = Number(l.limit_value);
      if (!Number.isFinite(limit) || limit <= 0) continue;
      const pct = (100 * n(l.current_value)) / limit;
      const err = l.resource_name === "sessions" ? "ORA-00018" : "ORA-00020";
      const what = `${l.resource_name} are at ${pct.toFixed(0)}% of their limit (${l.current_value}/${limit}, peak ${l.peak_value})`;
      if (pct >= t.connectionsCriticalPct) findings.push({ severity: "critical", message: `${what[0].toUpperCase()}${what.slice(1)}; new logins will soon fail with ${err}.` });
      else if (pct >= t.connectionsWarnPct) findings.push({ severity: "warning", message: `${what[0].toUpperCase()}${what.slice(1)}; check for leaking connections or raise the limit.` });
    }
    const c = cache?.[0];
    const hit = c && n(c.logical_reads) > 0 ? Math.round(1000 * (1 - n(c.physical_reads) / n(c.logical_reads))) / 10 : null;
    if (hit !== null && n(c?.logical_reads) > 1_000_000 && hit < 90)
      findings.push({ severity: "info", message: `Buffer cache hit ratio is ${hit}% since startup. On its own it proves little; look at top_queries for the statements doing the physical reads.` });
    if (s.login === "SYS" || n(s.dba_roles) > 0 || n(s.power_privs) > 0)
      findings.push({ severity: "warning", message: `This tool is logged in as ${s.login}, which has DBA-level privileges. Use a monitoring login with only CREATE SESSION and SELECT_CATALOG_ROLE instead (see sql/create_monitor_role.oracle.sql).` });
    if (!findings.length) findings.push({ severity: "ok", message: `Sessions and processes are within their limits${hit !== null ? `; buffer cache hit ratio ${hit}%` : ""}.` });
    return {
      id: this.id, title: this.title,
      summary: `Oracle ${s.version}, ${s.database_role} ${s.open_mode}, container ${s.container}, up ${mins(n(s.uptime_seconds))}.`,
      findings,
      rows: [{ ...s, buffer_cache_hit_pct: hit }, ...(limits ?? [])],
      notes: notVisible([...(limits ? [] : ["v$resource_limit"]), ...(cache ? [] : ["v$sysstat"])]),
    };
  },
};

// ---------------------------------------------------------------- active sessions
export const activeSessions: Check = {
  id: "active_sessions",
  title: "Active sessions and long-running work",
  description: "User sessions doing work right now, longest first, with what they wait on. Flags long-running calls and sessions sitting idle with an open transaction (they hold row locks and undo).",
  async run({ db, cfg }) {
    const rows = await db.query(`
      SELECT s.sid, s.serial# AS serial, s.username AS login, s.program, s.module, s.status, s.event, s.wait_class,
             s.last_call_et AS seconds_in_state, s.sql_id,
             CASE WHEN s.taddr IS NOT NULL THEN 1 ELSE 0 END AS open_transaction,
             (SELECT q.sql_text FROM v$sql q WHERE q.sql_id = NVL(s.sql_id, s.prev_sql_id) AND ROWNUM = 1) AS query
        FROM v$session s
       WHERE s.type = 'USER' AND s.sid <> SYS_CONTEXT('USERENV', 'SID')
         AND (s.status = 'ACTIVE' OR s.taddr IS NOT NULL)
       ORDER BY s.last_call_et DESC
       FETCH FIRST :maxRows ROWS ONLY`, { maxRows: cfg.maxRows });
    const t = cfg.thresholds;
    const findings: Finding[] = [];
    for (const r of rows) {
      const secs = n(r.seconds_in_state);
      const who = `sid ${r.sid} (${r.login ?? "no user"}, ${r.program || "no program"})`;
      if (r.status === "ACTIVE" && secs >= t.veryLongQuerySeconds)
        findings.push({ severity: "critical", message: `${who} has run one statement for ${mins(secs)}.` });
      else if (r.status === "ACTIVE" && secs >= t.longQuerySeconds)
        findings.push({ severity: "warning", message: `${who} has run one statement for ${mins(secs)}.` });
      if (r.status !== "ACTIVE" && n(r.open_transaction) === 1 && secs >= t.idleInTransactionSeconds)
        findings.push({ severity: "warning", message: `${who} has sat idle inside an open transaction for ${mins(secs)}; it holds its row locks and its undo.` });
    }
    if (!findings.length) findings.push({ severity: "ok", message: rows.length ? `${plural(rows.length, "session")} working; none past the thresholds.` : "No user sessions doing work right now." });
    return {
      id: this.id, title: this.title, summary: `${plural(rows.length, "active or in-transaction session")}.`, findings,
      rows: rows.map((r) => ({ ...r, query: showQuery(r.query, cfg.queryText) })),
    };
  },
};

// ---------------------------------------------------------------- blocking locks
export const blockingLocks: Check = {
  id: "blocking_locks",
  title: "Blocking locks",
  description: "Who is blocking whom right now (all RAC instances): each waiting session, the session blocking it, and how long it has waited. Names the root blockers.",
  async run({ db, cfg }) {
    const rows = await db.query(`
      SELECT w.inst_id AS waiting_instance, w.sid AS waiting_sid, w.username AS waiting_login, w.event AS waiting_event,
             ROUND(w.wait_time_micro / 1000000) AS waiting_seconds,
             (SELECT q.sql_text FROM gv$sql q WHERE q.inst_id = w.inst_id AND q.sql_id = w.sql_id AND ROWNUM = 1) AS waiting_query,
             b.inst_id AS blocking_instance, b.sid AS blocking_sid, b.serial# AS blocking_serial, b.username AS blocking_login,
             b.program AS blocking_program, b.status AS blocking_status, b.last_call_et AS blocking_seconds_in_state,
             (SELECT q.sql_text FROM gv$sql q WHERE q.inst_id = b.inst_id AND q.sql_id = NVL(b.sql_id, b.prev_sql_id) AND ROWNUM = 1) AS blocking_query,
             CASE WHEN b.blocking_session IS NULL THEN 1 ELSE 0 END AS blocking_is_root
        FROM gv$session w
        JOIN gv$session b ON b.inst_id = w.blocking_instance AND b.sid = w.blocking_session
       WHERE w.blocking_session_status = 'VALID'
       ORDER BY waiting_seconds DESC
       FETCH FIRST :maxRows ROWS ONLY`, { maxRows: cfg.maxRows });
    const findings: Finding[] = [];
    const roots = new Map<string, { count: number; worst: number; row: Record<string, unknown> }>();
    for (const r of rows) {
      if (n(r.blocking_is_root) !== 1) continue;
      const k = `${r.blocking_instance}:${r.blocking_sid}`;
      const cur = roots.get(k) ?? { count: 0, worst: 0, row: r };
      cur.count++;
      cur.worst = Math.max(cur.worst, n(r.waiting_seconds));
      roots.set(k, cur);
    }
    for (const { count, worst, row } of roots.values())
      findings.push({
        severity: worst >= cfg.thresholds.longQuerySeconds ? "critical" : "warning",
        message: `sid ${row.blocking_sid}, serial ${row.blocking_serial} (${row.blocking_login ?? "no user"}, ${row.blocking_program || "no program"}, status ${row.blocking_status}) is blocking ${plural(count, "session")}; the longest has waited ${mins(worst)}.`,
      });
    if (!rows.length) findings.push({ severity: "ok", message: "No session is waiting on another session's lock." });
    return {
      id: this.id, title: this.title,
      summary: rows.length ? `${plural(rows.length, "blocked session")}, ${plural(roots.size, "root blocker")}.` : "No blocking.",
      findings,
      rows: rows.map((r) => ({ ...r, waiting_query: showQuery(r.waiting_query, cfg.queryText), blocking_query: showQuery(r.blocking_query, cfg.queryText) })),
      notes: roots.size ? ["To end a root blocker after checking what it is doing: ALTER SYSTEM KILL SESSION 'sid,serial#,@instance' IMMEDIATE. This tool never does it for you."] : [],
    };
  },
};

// ---------------------------------------------------------------- top statements
export const topQueries: Check = {
  id: "top_queries",
  title: "Top statements by total time",
  description: "The statements in the shared pool using the most elapsed time since they were loaded (v$sqlarea; no Diagnostics Pack needed). Oracle's own schemas are left out.",
  async run({ db, cfg }) {
    const rows = await db.query(`
      SELECT sql_id, parsing_schema_name AS schema, executions,
             ROUND(elapsed_time / 1000, 1) AS total_ms,
             ROUND(elapsed_time / NULLIF(executions, 0) / 1000, 2) AS mean_ms,
             buffer_gets, disk_reads, rows_processed,
             ROUND(100 * GREATEST(0, 1 - disk_reads / NULLIF(buffer_gets, 0)), 1) AS cache_hit_pct,
             ROUND(100 * elapsed_time / NULLIF(SUM(elapsed_time) OVER (), 0), 1) AS pct_of_total,
             sql_text AS query
        FROM v$sqlarea
       WHERE ${NOT_ORACLE("parsing_schema_name")}
         AND NVL(module, '-') <> '${OWN_MODULE}'
       ORDER BY elapsed_time DESC
       FETCH FIRST :maxRows ROWS ONLY`, { maxRows: cfg.maxRows });
    const findings: Finding[] = [];
    const top = rows[0];
    if (top && n(top.pct_of_total) >= 40)
      findings.push({ severity: "info", message: `One statement (sql_id ${top.sql_id}) accounts for ${top.pct_of_total}% of the elapsed time in the shared pool; tuning it is the biggest single win.` });
    for (const r of rows.slice(0, 5))
      if (n(r.executions) >= 100 && r.cache_hit_pct !== null && n(r.cache_hit_pct) < 90)
        findings.push({ severity: "warning", message: `sql_id ${r.sql_id} reads much of its data from disk (${r.cache_hit_pct}% from the buffer cache over ${fmt(r.executions)} executions); check its plan and indexes.` });
    if (!findings.length) findings.push({ severity: "ok", message: rows.length ? "No single statement dominates." : "No application statements in the shared pool yet." });
    return {
      id: this.id, title: this.title, summary: `Top ${plural(rows.length, "statement")} by elapsed time.`, findings,
      rows: rows.map((r) => ({ ...r, query: showQuery(r.query, cfg.queryText) })),
      notes: ["The shared pool only holds statements still cached; for history (what ran last night) you need AWR, which is part of the Diagnostics Pack, or Statspack."],
    };
  },
};

// ---------------------------------------------------------------- storage
export const storage: Check = {
  id: "storage",
  title: "Storage: tablespaces and biggest segments",
  description: "How full each tablespace is against its maximum size (counting autoextend), and the largest tables and indexes outside Oracle's own schemas.",
  async run({ db, cfg }) {
    const spaces = await db.optional(`
      SELECT m.tablespace_name, t.contents, ROUND(m.used_percent, 1) AS used_pct,
             ROUND(m.used_space * t.block_size / 1048576) AS used_mb,
             ROUND(m.tablespace_size * t.block_size / 1048576) AS max_mb
        FROM dba_tablespace_usage_metrics m JOIN dba_tablespaces t ON t.tablespace_name = m.tablespace_name
       ORDER BY m.used_percent DESC`);
    const segments = await db.query(`
      SELECT owner, segment_name AS name, LOWER(segment_type) AS kind, tablespace_name,
             ROUND(SUM(bytes) / 1048576, 1) AS size_mb, SUM(bytes) AS total_bytes
        FROM dba_segments
       WHERE ${NOT_ORACLE("owner")}
       GROUP BY owner, segment_name, segment_type, tablespace_name
       ORDER BY SUM(bytes) DESC
       FETCH FIRST :maxRows ROWS ONLY`, { maxRows: cfg.maxRows });
    const t = cfg.thresholds;
    const findings: Finding[] = [];
    for (const s of spaces ?? []) {
      if (s.contents !== "PERMANENT") continue; // undo and temp run full by design
      const pct = n(s.used_pct);
      const what = `Tablespace ${s.tablespace_name} is ${pct}% full (${fmt(s.used_mb)} of ${fmt(s.max_mb)} MB, counting autoextend)`;
      if (pct >= t.spaceCriticalPct) findings.push({ severity: "critical", message: `${what}; inserts will soon fail with ORA-01653. Add a datafile or raise MAXSIZE now.` });
      else if (pct >= t.spaceWarnPct) findings.push({ severity: "warning", message: `${what}; plan more space before inserts fail.` });
    }
    const total = segments.reduce((a, r) => a + n(r.total_bytes), 0);
    for (const r of segments.slice(0, 3))
      if (total > 0 && n(r.total_bytes) / total > 0.5 && n(r.total_bytes) > 1e9)
        findings.push({ severity: "info", message: `${r.owner}.${r.name} (${r.kind}) holds ${fmt(r.size_mb)} MB, over half of the space listed; it is the place to look first for archiving, partitioning or compression.` });
    if (!findings.length)
      findings.push({ severity: "ok", message: spaces ? `Every permanent tablespace is under ${t.spaceWarnPct}% of its maximum size.` : "Largest segments listed below." });
    return {
      id: this.id, title: this.title,
      summary: `${plural(spaces?.length ?? 0, "tablespace")}; largest ${plural(segments.length, "segment")} listed.`,
      findings,
      rows: [...(spaces ?? []).map((s) => ({ kind: "tablespace", ...s })), ...segments],
      notes: [
        "Autoextend counts toward the maximum, so the disk under the datafiles must really have that room; check the file system or ASM separately.",
        ...notVisible(spaces ? [] : ["dba_tablespace_usage_metrics"]),
      ],
    };
  },
};

// ---------------------------------------------------------------- index health
export const indexHealth: Check = {
  id: "index_health",
  title: "Index health",
  description: "Unusable indexes and index partitions, and large tables that cached execution plans read with full table scans (a likely missing index).",
  async run({ db, cfg }) {
    const unusable = await db.query(`
      SELECT * FROM (
        SELECT owner, index_name, table_name, CAST(NULL AS VARCHAR2(128)) AS partition_name
          FROM dba_indexes WHERE status = 'UNUSABLE' AND ${NOT_ORACLE("owner")}
        UNION ALL
        SELECT p.index_owner, p.index_name, i.table_name, p.partition_name
          FROM dba_ind_partitions p JOIN dba_indexes i ON i.owner = p.index_owner AND i.index_name = p.index_name
         WHERE p.status = 'UNUSABLE' AND ${NOT_ORACLE("p.index_owner")})
      FETCH FIRST :maxRows ROWS ONLY`, { maxRows: cfg.maxRows });
    const scans = await db.query(`
      SELECT owner, table_name, num_rows, SUM(executions) AS executions, COUNT(DISTINCT sql_id) AS statements
        FROM (SELECT DISTINCT p.object_owner AS owner, p.object_name AS table_name, t.num_rows, s.sql_id, s.child_number, s.executions
                FROM v$sql_plan p
                JOIN v$sql s ON s.sql_id = p.sql_id AND s.child_number = p.child_number AND s.address = p.address
                JOIN dba_tables t ON t.owner = p.object_owner AND t.table_name = p.object_name
               WHERE p.operation = 'TABLE ACCESS' AND p.options LIKE '%FULL'
                 AND ${NOT_ORACLE("p.object_owner")} AND NVL(s.module, '-') <> '${OWN_MODULE}')
       GROUP BY owner, table_name, num_rows
       ORDER BY SUM(executions) DESC
       FETCH FIRST :maxRows ROWS ONLY`, { maxRows: cfg.maxRows });
    const findings: Finding[] = [];
    for (const r of unusable)
      findings.push({ severity: "warning", message: `Index ${r.owner}.${r.index_name}${r.partition_name ? ` (partition ${r.partition_name})` : ""} on ${r.table_name} is UNUSABLE; queries can't use it, and DML on that table can fail with ORA-01502. Rebuild it.` });
    for (const r of scans)
      if (n(r.num_rows) >= 100_000 && n(r.executions) >= 100)
        findings.push({ severity: "warning", message: `${r.owner}.${r.table_name} (${fmt(r.num_rows)} rows by its statistics) is read with full table scans by ${plural(n(r.statements), "cached statement")}, run ${fmt(r.executions)} times; a query on it probably needs an index.` });
    if (!findings.length) findings.push({ severity: "ok", message: "No unusable indexes, and no large table read by frequent full scans in cached plans." });
    return {
      id: this.id, title: this.title,
      summary: `${plural(unusable.length, "unusable index")}; ${plural(scans.length, "table")} read by full scans in cached plans.`,
      findings,
      rows: [...unusable.map((r) => ({ issue: "unusable", ...r })), ...scans.map((r) => ({ issue: "full scans", ...r }))],
      notes: ["Full scans are counted from plans still in the shared pool. A full scan of a small table, or a report that reads most of a table, is often the right plan."],
    };
  },
};

// ---------------------------------------------------------------- optimizer statistics & invalid objects
export const maintenance: Check = {
  id: "maintenance",
  title: "Optimizer statistics and invalid objects",
  description: "Whether the automatic statistics job is on, tables with stale or missing optimizer statistics, and invalid objects (views, packages, procedures) outside Oracle's own schemas.",
  async run({ db, cfg }) {
    const auto = await db.optional(`SELECT status FROM dba_autotask_client WHERE client_name = 'auto optimizer stats collection'`);
    const stats = await db.query(`
      SELECT s.owner, s.table_name, s.num_rows, TO_CHAR(s.last_analyzed, 'YYYY-MM-DD HH24:MI') AS last_analyzed, s.stale_stats, s.stattype_locked
        FROM dba_tab_statistics s JOIN dba_tables t ON t.owner = s.owner AND t.table_name = s.table_name
       WHERE s.object_type = 'TABLE' AND t.temporary = 'N' AND ${NOT_ORACLE("s.owner")}
         AND (s.stale_stats = 'YES' OR s.last_analyzed IS NULL)
       ORDER BY s.num_rows DESC NULLS LAST
       FETCH FIRST :maxRows ROWS ONLY`, { maxRows: cfg.maxRows });
    const invalid = await db.query(`
      SELECT owner, object_type, object_name, TO_CHAR(last_ddl_time, 'YYYY-MM-DD HH24:MI') AS last_ddl, COUNT(*) OVER () AS total
        FROM dba_objects
       WHERE status = 'INVALID' AND ${NOT_ORACLE("owner")}
       ORDER BY owner, object_type, object_name
       FETCH FIRST :maxRows ROWS ONLY`, { maxRows: cfg.maxRows });
    const findings: Finding[] = [];
    if (auto?.[0] && auto[0].status !== "ENABLED")
      findings.push({ severity: "warning", message: `The automatic optimizer statistics job is ${String(auto[0].status).toLowerCase()}; statistics will go stale unless another job gathers them.` });
    const stale = stats.filter((r) => r.stale_stats === "YES");
    for (const r of stale.slice(0, 10))
      findings.push({ severity: "warning", message: `${r.owner}.${r.table_name} has stale optimizer statistics (last gathered ${r.last_analyzed ?? "never"}, ${fmt(r.num_rows)} rows then)${r.stattype_locked ? `, and they are locked (${r.stattype_locked})` : ""}; plans for queries on it may be off.` });
    const never = stats.filter((r) => !r.last_analyzed);
    if (never.length)
      findings.push({ severity: "info", message: `${plural(never.length, "table")} ${never.length === 1 ? "has" : "have"} never been analyzed, for example ${never[0].owner}.${never[0].table_name}.` });
    if (invalid.length) {
      const first = invalid[0];
      findings.push({ severity: "warning", message: `${plural(n(first.total), "invalid object")}, for example ${String(first.object_type).toLowerCase()} ${first.owner}.${first.object_name}; calls to them fail until they recompile (ALTER ... COMPILE, or UTL_RECOMP for many).` });
    }
    if (!findings.length) findings.push({ severity: "ok", message: "Statistics are current and no objects are invalid." });
    return {
      id: this.id, title: this.title,
      summary: `auto statistics job ${auto?.[0] ? String(auto[0].status).toLowerCase() : "not visible"}; ${plural(stale.length, "stale table")}; ${plural(n(invalid[0]?.total), "invalid object")}.`,
      findings,
      rows: [...stats.map((r) => ({ kind: "statistics", ...r })), ...invalid.map((r) => ({ kind: "invalid object", ...r }))],
      notes: [
        "Oracle notices table changes in memory and records them periodically, so very recent changes may not show as stale yet.",
        ...notVisible(auto ? [] : ["dba_autotask_client"]),
      ],
    };
  },
};

// ---------------------------------------------------------------- archiving, recovery area, backups, Data Guard
const intervalSeconds = (v: unknown) => {
  const m = /([+-])?(\d+) (\d+):(\d+):(\d+)/.exec(String(v ?? ""));
  return m ? Number(m[2]) * 86400 + Number(m[3]) * 3600 + Number(m[4]) * 60 + Number(m[5]) : null;
};

export const replicationBackup: Check = {
  id: "replication_backup",
  title: "Archiving, recovery area, backups and Data Guard",
  description: "ARCHIVELOG mode, archive destination errors, how full the fast recovery area is, Data Guard transport and apply lag, and when the last RMAN backup finished.",
  async run({ db, cfg }) {
    const [d] = await db.query(`SELECT log_mode, database_role, force_logging, flashback_on FROM v$database`);
    const dests = await db.optional(`
      SELECT dest_id, dest_name, status, destination, error FROM v$archive_dest
       WHERE status <> 'INACTIVE' AND destination IS NOT NULL ORDER BY dest_id`);
    const fra = await db.optional(`
      SELECT name, ROUND(space_limit / 1048576) AS limit_mb, ROUND(space_used / 1048576) AS used_mb,
             ROUND(space_reclaimable / 1048576) AS reclaimable_mb, number_of_files,
             ROUND(100 * (space_used - space_reclaimable) / NULLIF(space_limit, 0), 1) AS used_pct
        FROM v$recovery_file_dest WHERE space_limit > 0`);
    const lag = await db.optional(`SELECT name, value, unit, time_computed FROM v$dataguard_stats WHERE name IN ('transport lag', 'apply lag')`);
    const rman = await db.optional(`
      SELECT TO_CHAR(MAX(CASE WHEN input_type LIKE 'DB%' THEN end_time END), 'YYYY-MM-DD HH24:MI') AS last_database_backup,
             ROUND(SYSDATE - MAX(CASE WHEN input_type LIKE 'DB%' THEN end_time END), 1) AS database_backup_age_days,
             TO_CHAR(MAX(CASE WHEN input_type = 'ARCHIVELOG' THEN end_time END), 'YYYY-MM-DD HH24:MI') AS last_archivelog_backup
        FROM v$rman_backup_job_details WHERE status LIKE 'COMPLETED%'`);
    const t = cfg.thresholds;
    const findings: Finding[] = [];
    if (d.log_mode !== "ARCHIVELOG")
      findings.push({ severity: "warning", message: "The database runs in NOARCHIVELOG mode: no point-in-time recovery, and backups need the database closed. Fine for a test system, not for production." });
    for (const x of dests ?? [])
      if (x.status !== "VALID" || x.error)
        findings.push({ severity: "critical", message: `Archive destination ${x.dest_name} is ${x.status}${x.error ? ` (${x.error})` : ""}; if every required destination fails, the archiver stops and the database stops accepting changes.` });
    for (const f of fra ?? []) {
      const pct = n(f.used_pct);
      if (pct >= t.spaceCriticalPct) findings.push({ severity: "critical", message: `The fast recovery area is ${pct}% full after reclaimable space (${fmt(f.used_mb)} of ${fmt(f.limit_mb)} MB); when it fills, archiving stops and the database hangs.` });
      else if (pct >= t.spaceWarnPct) findings.push({ severity: "warning", message: `The fast recovery area is ${pct}% full after reclaimable space; back up and delete archived logs, or raise DB_RECOVERY_FILE_DEST_SIZE.` });
    }
    for (const l of lag ?? []) {
      const secs = intervalSeconds(l.value);
      if (secs === null) continue;
      if (secs >= 1800) findings.push({ severity: "critical", message: `Data Guard ${l.name} is ${mins(secs)}; a failover now would lose or delay that much work.` });
      else if (secs >= 300) findings.push({ severity: "warning", message: `Data Guard ${l.name} is ${mins(secs)}.` });
    }
    const b = rman?.[0];
    if (rman && !b?.last_database_backup)
      findings.push({ severity: "info", message: "No completed RMAN database backup is recorded here. If you back up another way (storage snapshots, a backup appliance, Autonomous Database), confirm it there." });
    else if (b && n(b.database_backup_age_days) > 7)
      findings.push({ severity: "warning", message: `The last completed RMAN database backup finished ${b.database_backup_age_days} days ago (${b.last_database_backup}).` });
    if (!findings.length) findings.push({ severity: "ok", message: "ARCHIVELOG mode, archive destinations healthy, recovery area and backups in order." });
    return {
      id: this.id, title: this.title,
      summary: `${d.log_mode}, ${d.database_role}; ${plural(dests?.length ?? 0, "archive destination")}; last database backup ${b?.last_database_backup ?? "not recorded"}.`,
      findings,
      rows: [
        { kind: "database", ...d },
        ...(dests ?? []).map((x) => ({ kind: "archive destination", ...x })),
        ...(fra ?? []).map((x) => ({ kind: "recovery area", ...x })),
        ...(lag ?? []).map((x) => ({ kind: "data guard", ...x })),
        ...(b ? [{ kind: "rman", ...b }] : []),
      ],
      notes: notVisible([
        ...(dests ? [] : ["v$archive_dest"]),
        ...(fra ? [] : ["v$recovery_file_dest"]),
        ...(lag ? [] : ["v$dataguard_stats"]),
        ...(rman ? [] : ["v$rman_backup_job_details"]),
      ]),
    };
  },
};

export const ORACLE_CHECKS: Check[] = [overview, activeSessions, blockingLocks, topQueries, storage, indexHealth, maintenance, replicationBackup];
