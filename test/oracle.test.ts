import oracledb from "oracledb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, type Config } from "../src/config.js";
import { bindChecks } from "../src/engine.js";
import { activeSessions, blockingLocks, indexHealth, maintenance, ORACLE_CHECKS, overview, replicationBackup, storage, topQueries } from "../src/oracle/checks.js";
import { OracleSource } from "../src/oracle/source.js";
import { formatReport } from "../src/report.js";
import { runAll } from "../src/server.js";
import { admin, APP_PASSWORD, APP_USER, connectAs, monitorUrl, ORACLE_URL, setupOracleFixture } from "./oracle-fixture.js";

const run = ORACLE_URL ? describe : describe.skip;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

run("Oracle checks against a real server", () => {
  let cfg: Config;
  let db: OracleSource;
  let adminDb: OracleSource;

  beforeAll(async () => {
    await setupOracleFixture();
    cfg = loadConfig({ DBA_CHECKUP_DATABASE_URL: monitorUrl(), DBA_CHECKUP_AUDIT_LOG: "off" });
    cfg.thresholds = { ...cfg.thresholds, longQuerySeconds: 1, veryLongQuerySeconds: 3600, idleInTransactionSeconds: 1 };
    db = new OracleSource(cfg.oracle!, cfg.statementTimeoutMs);
    adminDb = new OracleSource(admin(), 10_000);
  });

  afterAll(async () => {
    await db?.close();
    await adminDb?.close();
  });

  it("can never write, even if a check tried to", async () => {
    await expect(db.query(`DELETE FROM ${APP_USER}.orders`)).rejects.toThrow(/Only SELECT/);
    await expect(db.query(`SELECT * FROM ${APP_USER}.orders`)).rejects.toThrow(/ORA-00942/); // the monitoring login can't read business data
    // even an admin login can't lock or change rows inside the read-only transaction
    await expect(adminDb.query(`SELECT * FROM ${APP_USER}.orders WHERE id = 1 FOR UPDATE`)).rejects.toThrow(/ORA-01456/);
  });

  it("overview warns about a DBA login and not about the monitoring login", async () => {
    const mon = await overview.run({ db, cfg });
    console.log("overview:", mon.summary, mon.notes);
    expect(mon.findings.some((f) => /DBA-level privileges/.test(f.message))).toBe(false);
    const sup = await overview.run({ db: adminDb, cfg });
    expect(sup.findings.some((f) => f.severity === "warning" && /DBA-level privileges/.test(f.message))).toBe(true);
  });

  it("finds blocking, long-running work and idle transactions, and masks the literals", async () => {
    const [holder, waiter, sleeper] = await Promise.all([0, 1, 2].map(() => connectAs(APP_USER, APP_PASSWORD)));
    const sid = (await holder.execute<{ SID: string }>(`SELECT SYS_CONTEXT('USERENV', 'SID') AS sid FROM dual`, [], { outFormat: oracledb.OUT_FORMAT_OBJECT })).rows![0].SID;
    await holder.execute(`UPDATE orders SET total = total + 1 WHERE id = 1`);
    const blocked = waiter.execute(`UPDATE orders SET total = 0 WHERE id = 1 AND customer_email <> 'secret.person@example.com'`);
    const slow = sleeper.execute(`BEGIN DBMS_SESSION.SLEEP(5); END;`);
    await sleep(2500);

    const b = await blockingLocks.run({ db, cfg });
    expect(b.rows.length).toBe(1);
    expect(b.findings[0].message).toContain(`sid ${sid},`);
    expect(JSON.stringify(b.rows)).not.toContain("secret.person");

    const a = await activeSessions.run({ db, cfg });
    expect(a.findings.some((f) => /idle inside an open transaction/.test(f.message))).toBe(true);
    expect(a.findings.some((f) => /has run one statement/.test(f.message))).toBe(true);
    expect(JSON.stringify(a.rows)).not.toContain("secret.person");

    await holder.rollback();
    await blocked;
    await waiter.rollback();
    await slow;
    await Promise.all([holder.close(), waiter.close(), sleeper.close()]);
  });

  it("finds the unusable index, the full-scan table, stale statistics and the invalid view", async () => {
    const idx = await indexHealth.run({ db, cfg });
    const im = idx.findings.map((f) => f.message).join("\n");
    expect(im).toMatch(/EVENTS_NOTE_IDX on EVENTS is UNUSABLE/);
    expect(im).toMatch(/DBA_CHECKUP_APP\.EVENTS \(120,000 rows .*full table scans/);
    const m = await maintenance.run({ db, cfg });
    console.log("maintenance:", m.summary, m.notes);
    const mm = m.findings.map((f) => f.message).join("\n");
    expect(mm).toMatch(/DBA_CHECKUP_APP\.CHURN has stale optimizer statistics/);
    expect(mm).toMatch(/invalid object.*V_BROKEN/);
  });

  it("reads top statements, storage, recovery settings and builds a report", async () => {
    const top = await topQueries.run({ db, cfg });
    expect(top.rows.some((r) => r.schema === APP_USER.toUpperCase())).toBe(true);
    expect(JSON.stringify(top.rows)).not.toContain("dba-checkup-mcp");
    const st = await storage.run({ db, cfg });
    expect(st.rows.some((r) => r.kind === "tablespace" && r.tablespace_name === "USERS")).toBe(true);
    expect(st.rows.some((r) => r.name === "EVENTS")).toBe(true);
    const rep = await replicationBackup.run({ db, cfg });
    console.log("replication_backup:", rep.summary, rep.findings.map((f) => f.message), rep.notes);
    const { results, failures } = await runAll(bindChecks(ORACLE_CHECKS, db, cfg));
    expect(failures).toEqual([]);
    const report = formatReport(results, failures);
    console.log(report.text);
    expect(report.counts.warning).toBeGreaterThan(0);
  });
});
