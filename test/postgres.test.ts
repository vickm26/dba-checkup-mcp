import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, type Config } from "../src/config.js";
import { bindChecks } from "../src/engine.js";
import { ALL_CHECKS, activeSessions, blockingLocks, indexHealth, maintenance, overview, replicationBackup, storage, topQueries } from "../src/postgres/checks.js";
import { explainQuery } from "../src/postgres/explain.js";
import { PostgresSource } from "../src/postgres/source.js";
import { formatReport } from "../src/report.js";
import { runAll } from "../src/server.js";
import { ADMIN_URL, DB_NAME, setupFixture, urlFor } from "./fixture.js";

const run = ADMIN_URL ? describe : describe.skip;

run("PostgreSQL checks against a real server", () => {
  let cfg: Config;
  let db: PostgresSource;
  let adminDb: PostgresSource;

  beforeAll(async () => {
    await setupFixture();
    cfg = loadConfig({ DBA_CHECKUP_DATABASE_URL: urlFor("dba_checkup", "test-only"), DBA_CHECKUP_AUDIT_LOG: "off" });
    cfg.thresholds = { ...cfg.thresholds, longQuerySeconds: 1, veryLongQuerySeconds: 3600, idleInTransactionSeconds: 1 };
    db = new PostgresSource(cfg);
    const admin = new URL(ADMIN_URL!);
    adminDb = new PostgresSource({ connectionString: urlFor(admin.username, decodeURIComponent(admin.password) || null), statementTimeoutMs: 10_000 });
  });

  afterAll(async () => {
    await db?.close();
    await adminDb?.close();
  });

  it("can never write, even if a check tried to", async () => {
    await expect(db.query("CREATE TABLE should_fail (i int)")).rejects.toThrow(/read-only/);
    await expect(adminDb.query("DELETE FROM orders")).rejects.toThrow(/read-only/);
  });

  it("overview warns about a superuser login and not about the monitoring login", async () => {
    const mon = await overview.run({ db, cfg });
    expect(mon.findings.some((f) => /superuser/.test(f.message))).toBe(false);
    expect(mon.rows[0].read_only).toBe("on");
    const sup = await overview.run({ db: adminDb, cfg });
    expect(sup.findings.some((f) => f.severity === "warning" && /superuser/.test(f.message))).toBe(true);
  });

  it("finds blocking, long-running work and idle transactions, and masks the literals", async () => {
    const admin = new URL(ADMIN_URL!);
    const adminUrl = urlFor(admin.username, decodeURIComponent(admin.password) || null);
    const [holder, waiter, sleeper] = [0, 1, 2].map(() => new pg.Client({ connectionString: adminUrl }));
    await Promise.all([holder.connect(), waiter.connect(), sleeper.connect()]);
    const [{ pid: holderPid }] = (await holder.query("SELECT pg_backend_pid() AS pid")).rows;
    await holder.query("BEGIN");
    await holder.query("UPDATE orders SET total = total + 1 WHERE id = 1");
    const blocked = waiter.query("UPDATE orders SET total = 0 WHERE id = 1 AND customer_email <> 'secret.person@example.com'");
    const slow = sleeper.query("SELECT pg_sleep(4), 'card 4111111111111111' AS secret");
    await new Promise((r) => setTimeout(r, 1800));

    const b = await blockingLocks.run({ db, cfg });
    expect(b.rows.length).toBe(1);
    expect(b.findings[0].message).toContain(`pid ${holderPid}`);
    expect(JSON.stringify(b.rows)).not.toContain("secret.person");

    const a = await activeSessions.run({ db, cfg });
    const text = JSON.stringify(a.rows);
    expect(text).not.toContain("4111111111111111");
    expect(text).toContain("pg_sleep(?)");
    expect(a.findings.some((f) => /idle inside an open transaction/.test(f.message))).toBe(true);
    expect(a.findings.some((f) => /has run one statement/.test(f.message))).toBe(true);

    await holder.query("ROLLBACK");
    await blocked;
    await slow;
    await Promise.all([holder.end(), waiter.end(), sleeper.end()]);
  });

  it("finds the invalid index, the unused index, the full-scan table and the dead rows", async () => {
    const idx = await indexHealth.run({ db, cfg });
    const msgs = idx.findings.map((f) => f.message).join("\n");
    expect(msgs).toMatch(/dupes_v_uq .* is invalid/);
    expect(msgs).toMatch(/events_note_idx .* has not been used/);
    expect(msgs).toMatch(/public\.events .* full scans/);
    const m = await maintenance.run({ db, cfg });
    expect(m.findings.some((f) => /public\.churn is .*% dead rows/.test(f.message))).toBe(true);
  });

  it("reads top statements, storage, archiving and builds a report", async () => {
    const top = await topQueries.run({ db, cfg });
    expect(top.rows.length).toBeGreaterThan(0);
    const st = await storage.run({ db, cfg });
    expect(st.rows[0].name).toBe("events");
    const rep = await replicationBackup.run({ db, cfg });
    expect(rep.findings[0].message).toMatch(/archiving is off/);
    const { results, failures } = await runAll(bindChecks(ALL_CHECKS, db, cfg));
    expect(failures).toEqual([]);
    const report = formatReport(results, failures);
    expect(report.text).toContain("# Database health report");
    expect(report.counts.warning).toBeGreaterThan(0);
  });

  it("explains a SELECT without running it", async () => {
    const r = await explainQuery(db, "SELECT * FROM events", cfg);
    expect(r.findings[0].message).toMatch(/full scan/);
    await expect(explainQuery(db, "DELETE FROM events", cfg)).rejects.toThrow(/Only SELECT/);
    await expect(explainQuery(db, "SELECT * FROM orders", cfg)).rejects.toThrow(/needs SELECT on its tables/);
    expect(DB_NAME).toBe("dba_checkup_test");
  });
});
