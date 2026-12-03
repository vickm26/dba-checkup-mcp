import { describe, expect, it } from "vitest";
import { loadConfig, missingConnection, parseOracleUrl } from "../src/config.js";
import { maskSql, showQuery } from "../src/mask.js";
import { refuseReason } from "../src/postgres/explain.js";

describe("maskSql", () => {
  it("hides string and number literals but keeps the statement's shape", () => {
    expect(maskSql("SELECT * FROM users WHERE email = 'ana@example.com' AND age > 42")).toBe("SELECT * FROM users WHERE email = ? AND age > ?");
  });
  it("handles escaped quotes, dollar quotes, and keeps placeholders and identifiers", () => {
    expect(maskSql("SELECT 'it''s', $$secret$$, $tag$x$tag$ FROM t2 WHERE c1 = $1")).toBe("SELECT ?, ?, ? FROM t2 WHERE c1 = $1");
    expect(maskSql('SELECT "Col 9" FROM s1.t_2023')).toBe('SELECT "Col 9" FROM s1.t_2023');
  });
  it("handles Oracle quoting and keeps Oracle binds", () => {
    expect(maskSql("SELECT q'[it's a secret]', nq'{x}' FROM dual WHERE id = :1 AND n = 42 AND c = :name")).toBe("SELECT ?, ? FROM dual WHERE id = :1 AND n = ? AND c = :name");
    expect(maskSql("SELECT serial#, sid FROM v$session WHERE sid = 7")).toBe("SELECT serial#, sid FROM v$session WHERE sid = ?");
    expect(maskSql("BEGIN DBMS_SESSION.SLEEP(4); END;")).toBe("BEGIN DBMS_SESSION.SLEEP(?); END;");
  });
  it("follows the query-text policy", () => {
    expect(showQuery("SELECT 'x'", "masked")).toBe("SELECT ?");
    expect(showQuery("SELECT 'x'", "full")).toBe("SELECT 'x'");
    expect(showQuery("SELECT 'x'", "off")).toBeUndefined();
  });
});

describe("explain guard", () => {
  it("accepts a single SELECT", () => {
    expect(refuseReason("SELECT * FROM orders WHERE id = 5;")).toBeNull();
    expect(refuseReason("with t as (select 1) select * from t")).toBeNull();
  });
  it("refuses anything that could change data or run more than one statement", () => {
    expect(refuseReason("DELETE FROM orders")).toMatch(/Only SELECT/);
    expect(refuseReason("SELECT 1; DROP TABLE orders")).toMatch(/one statement/);
    expect(refuseReason("WITH d AS (DELETE FROM orders RETURNING *) SELECT * FROM d")).toMatch(/keyword/);
    expect(refuseReason("SELECT 1 /* ; */ ; SELECT 2")).toMatch(/one statement/);
    expect(refuseReason("SELECT 'drop table x' AS note")).toBeNull(); // words inside a string are fine
  });
});

describe("config", () => {
  it("has safe defaults and never logs to stdout", () => {
    const c = loadConfig({ DBA_CHECKUP_DATABASE_URL: "postgres://u@h/d" });
    expect(c.queryText).toBe("masked");
    expect(c.allowExplain).toBe(false);
    expect(c.maxRows).toBe(25);
    expect(loadConfig({ DBA_CHECKUP_MAX_ROWS: "5000" }).maxRows).toBe(200);
    expect(loadConfig({ DBA_CHECKUP_AUDIT_LOG: "off" }).auditLog).toBeNull();
  });
  it("picks the engine from the connection settings", () => {
    expect(loadConfig({ DBA_CHECKUP_DATABASE_URL: "postgres://u@h/d" }).engine).toBe("postgres");
    const o = loadConfig({ DBA_CHECKUP_DATABASE_URL: "oracle://mon:p%40ss@db.example.com:1522/ORCLPDB1" });
    expect(o.engine).toBe("oracle");
    expect(o.oracle).toEqual({ user: "mon", password: "p@ss", connectString: "db.example.com:1522/ORCLPDB1" });
    expect(parseOracleUrl("oracle://mon:x@host/FREEPDB1").connectString).toBe("host:1521/FREEPDB1");
    const t = loadConfig({ DBA_CHECKUP_ORACLE_CONNECT_STRING: "mydb_high", DBA_CHECKUP_ORACLE_USER: "mon", DBA_CHECKUP_ORACLE_PASSWORD: "x" });
    expect(t.engine).toBe("oracle");
    expect(t.oracle?.connectString).toBe("mydb_high");
    expect(missingConnection(t, {})).toBeNull();
    expect(missingConnection(loadConfig({ DBA_CHECKUP_ORACLE_CONNECT_STRING: "mydb_high" }), {})).toMatch(/oracle:\/\//);
    expect(missingConnection(loadConfig({}), {})).toMatch(/DBA_CHECKUP_DATABASE_URL/);
  });
});
