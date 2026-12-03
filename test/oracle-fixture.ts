import oracledb from "oracledb";
import { parseOracleUrl } from "../src/config.js";

/**
 * Builds a small Oracle schema with the problems a DBA looks for, using an admin login (tests only).
 * ORACLE_TEST_URL=oracle://system:password@localhost:1521/FREEPDB1
 */
export const ORACLE_URL = process.env.ORACLE_TEST_URL;
export const APP_USER = "dba_checkup_app";
export const APP_PASSWORD = "AppOnly_2026";
export const MON_USER = "dba_checkup";
export const MON_PASSWORD = "MonOnly_2026";

export const admin = () => parseOracleUrl(ORACLE_URL!);
export const monitorUrl = () => `oracle://${MON_USER}:${MON_PASSWORD}@${admin().connectString}`;
export const connectAs = (user: string, password: string) => oracledb.getConnection({ user, password, connectString: admin().connectString });

export async function setupOracleFixture(): Promise<void> {
  const c = await oracledb.getConnection(admin());
  const run = (sql: string) => c.execute(sql);
  try {
    for (const u of [MON_USER, APP_USER]) await run(`DROP USER ${u} CASCADE`).catch(() => undefined);
    // the monitoring login: the same two grants sql/create_monitor_role.oracle.sql gives
    await run(`CREATE USER ${MON_USER} IDENTIFIED BY "${MON_PASSWORD}"`);
    await run(`GRANT CREATE SESSION, SELECT_CATALOG_ROLE TO ${MON_USER}`);
    // the application schema
    await run(`CREATE USER ${APP_USER} IDENTIFIED BY "${APP_PASSWORD}" QUOTA UNLIMITED ON users`);
    await run(`GRANT CREATE SESSION, CREATE TABLE, CREATE VIEW TO ${APP_USER}`);
    const t = (name: string) => `${APP_USER}.${name}`;

    // customer data, used for blocking and to prove the monitoring login can't read it
    await run(`CREATE TABLE ${t("orders")} (id NUMBER PRIMARY KEY, customer_email VARCHAR2(100), total NUMBER) TABLESPACE users`);
    await run(`INSERT INTO ${t("orders")} SELECT LEVEL, 'c' || LEVEL || '@example.com', LEVEL FROM dual CONNECT BY LEVEL <= 1000`);

    // a big table read by full scans, with an index that becomes unusable
    await run(`CREATE TABLE ${t("events")} (id NUMBER PRIMARY KEY, kind VARCHAR2(10), note VARCHAR2(64)) TABLESPACE users`);
    await run(`INSERT INTO ${t("events")} SELECT LEVEL, 'k' || MOD(LEVEL, 50), 'note ' || LEVEL FROM dual CONNECT BY LEVEL <= 120000`);
    await run(`CREATE INDEX ${t("events_note_idx")} ON ${t("events")} (note)`);
    await c.commit();
    await run(`BEGIN DBMS_STATS.GATHER_TABLE_STATS('${APP_USER.toUpperCase()}', 'EVENTS'); END;`);
    await run(`ALTER INDEX ${t("events_note_idx")} UNUSABLE`);

    // a table whose statistics go stale: every row changes after stats are gathered
    await run(`CREATE TABLE ${t("churn")} (id NUMBER PRIMARY KEY, v NUMBER) TABLESPACE users`);
    await run(`INSERT INTO ${t("churn")} SELECT LEVEL, 0 FROM dual CONNECT BY LEVEL <= 20000`);
    await c.commit();
    await run(`BEGIN DBMS_STATS.GATHER_TABLE_STATS('${APP_USER.toUpperCase()}', 'CHURN'); END;`);
    await run(`UPDATE ${t("churn")} SET v = 1`);
    await c.commit();
    await run(`BEGIN DBMS_STATS.FLUSH_DATABASE_MONITORING_INFO; END;`);

    // an invalid view: the column it reads is dropped
    await run(`CREATE TABLE ${t("base")} (a NUMBER, b NUMBER) TABLESPACE users`);
    await run(`CREATE VIEW ${t("v_broken")} AS SELECT b FROM ${t("base")}`);
    await run(`ALTER TABLE ${t("base")} DROP COLUMN b`);
  } finally {
    await c.close();
  }

  // the application runs the same unindexed query 101 times
  const app = await connectAs(APP_USER, APP_PASSWORD);
  try {
    for (let i = 0; i < 101; i++) await app.execute(`SELECT COUNT(*) FROM events WHERE kind = 'k7'`);
  } finally {
    await app.close();
  }
}
