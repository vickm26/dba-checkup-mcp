import type { Config } from "../config.js";
import { bindChecks, type Engine } from "../engine.js";
import { ALL_CHECKS } from "./checks.js";
import { explainQuery } from "./explain.js";
import { PostgresSource } from "./source.js";

export function postgresEngine(cfg: Config): Engine {
  const db = new PostgresSource(cfg);
  return {
    kind: "postgres",
    label: "PostgreSQL",
    checks: bindChecks(ALL_CHECKS, db, cfg),
    explain: (sql) => explainQuery(db, sql, cfg),
    close: () => db.close(),
  };
}
