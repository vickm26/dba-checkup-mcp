import pg from "pg";

/** Builds a small database with the problems a DBA looks for, using an admin login (tests only). */
export const ADMIN_URL = process.env.TEST_DATABASE_URL;
export const DB_NAME = "dba_checkup_test";

export function urlFor(user: string, password: string | null, db = DB_NAME): string {
  const u = new URL(ADMIN_URL!);
  u.username = user;
  u.password = password ?? "";
  u.pathname = "/" + db;
  return u.toString();
}

export async function setupFixture(): Promise<void> {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dba_checkup') THEN
        CREATE ROLE dba_checkup LOGIN PASSWORD 'test-only';
      END IF; END $$`);
  await admin.query(`GRANT pg_monitor TO dba_checkup`);
  await admin.query(`GRANT CONNECT ON DATABASE ${DB_NAME} TO dba_checkup`);
  await admin.end();

  const c = new pg.Client({ connectionString: urlFor(new URL(ADMIN_URL!).username, decodeURIComponent(new URL(ADMIN_URL!).password) || null) });
  await c.connect();
  await c.query(`CREATE EXTENSION IF NOT EXISTS pg_stat_statements`);
  await c.query(`CREATE TABLE orders (id serial PRIMARY KEY, customer_email text, total numeric)`);
  await c.query(`INSERT INTO orders (customer_email, total) SELECT 'c' || g || '@example.com', g FROM generate_series(1, 1000) g`);
  // a big table read by full scans, with an index nobody uses
  await c.query(`CREATE TABLE events (id bigserial PRIMARY KEY, kind text, note text)`);
  await c.query(`INSERT INTO events (kind, note) SELECT 'k' || (g % 50), md5(g::text) FROM generate_series(1, 120000) g`);
  await c.query(`CREATE INDEX events_note_idx ON events (note)`);
  await c.query(`GRANT SELECT ON events TO dba_checkup`); // only this table is explainable
  // flush this session's pending insert counts first; otherwise they land after ANALYZE and the
  // table shows twice its real row count (PostgreSQL 15+ only, so older servers skip it)
  await c.query(`SELECT pg_stat_force_next_flush()`).catch(() => undefined);
  await c.query(`ANALYZE events`);
  for (let i = 0; i < 101; i++) await c.query(`SELECT count(*) FROM events WHERE kind = 'k7'`);
  // dead rows that autovacuum is not allowed to clean
  await c.query(`CREATE TABLE churn (id int PRIMARY KEY, v int) WITH (autovacuum_enabled = false)`);
  await c.query(`INSERT INTO churn SELECT g, 0 FROM generate_series(1, 20000) g`);
  await c.query(`UPDATE churn SET v = 1`);
  // an invalid index left by a failed CREATE INDEX CONCURRENTLY
  await c.query(`CREATE TABLE dupes (v int)`);
  await c.query(`INSERT INTO dupes VALUES (1), (1)`);
  await c.query(`CREATE UNIQUE INDEX CONCURRENTLY dupes_v_uq ON dupes (v)`).catch(() => undefined);
  await c.end();
}
