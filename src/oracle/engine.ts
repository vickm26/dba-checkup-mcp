import type { Config } from "../config.js";
import { bindChecks, type Engine } from "../engine.js";
import { ORACLE_CHECKS } from "./checks.js";
import { OracleSource } from "./source.js";

/**
 * Oracle has no explain_query: EXPLAIN PLAN writes the plan into PLAN_TABLE,
 * and nothing in this tool is allowed to write.
 */
export function oracleEngine(cfg: Config): Engine {
  const db = new OracleSource(cfg.oracle!, cfg.statementTimeoutMs);
  return {
    kind: "oracle",
    label: "Oracle Database",
    checks: bindChecks(ORACLE_CHECKS, db, cfg),
    close: () => db.close(),
  };
}
