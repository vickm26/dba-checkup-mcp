import type { Config, EngineKind } from "./config.js";
import type { CheckResult } from "./types.js";

/** One health check as written for a database engine: fixed SQL plus the rules that turn numbers into findings. */
export interface CheckDef<Source> {
  id: string;
  title: string;
  description: string;
  run(ctx: { db: Source; cfg: Config }): Promise<CheckResult>;
}

/** A check bound to a live connection, ready to run. */
export interface BoundCheck {
  id: string;
  title: string;
  description: string;
  run(): Promise<CheckResult>;
}

/** Everything the MCP server needs from a database engine. */
export interface Engine {
  kind: EngineKind;
  label: string;
  checks: BoundCheck[];
  /** Plans a SELECT without running it; only engines that can do this read-only offer it. */
  explain?: (sql: string) => Promise<CheckResult>;
  close(): Promise<void>;
}

export function bindChecks<Source>(checks: CheckDef<Source>[], db: Source, cfg: Config): BoundCheck[] {
  return checks.map((c) => ({ id: c.id, title: c.title, description: c.description, run: () => c.run({ db, cfg }) }));
}

/** Loads only the driver the configuration asks for. */
export async function createEngine(cfg: Config): Promise<Engine> {
  if (cfg.engine === "oracle") return (await import("./oracle/engine.js")).oracleEngine(cfg);
  return (await import("./postgres/engine.js")).postgresEngine(cfg);
}
