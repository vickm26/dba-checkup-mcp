import type { Config } from "../config.js";
import { maskSql } from "../mask.js";
import type { CheckResult, Finding } from "../types.js";
import type { PostgresSource } from "./source.js";

const FORBIDDEN = /\b(insert|update|delete|merge|create|alter|drop|truncate|grant|revoke|copy|call|do|lock|vacuum|analyze|refresh|set|reset|listen|notify|prepare|execute|discard|cluster|reindex|comment|security|load|import)\b/i;

/** Returns why a statement is refused, or null when it may be explained. */
export function refuseReason(sql: string): string | null {
  const stripped = sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").trim().replace(/;\s*$/, "");
  const masked = maskSql(stripped);
  if (!stripped) return "The statement is empty.";
  if (masked.includes(";")) return "Only one statement can be explained at a time.";
  if (!/^(select|with|values|table)\b/i.test(stripped)) return "Only SELECT queries can be explained.";
  if (FORBIDDEN.test(masked)) return "The statement contains a keyword that can change data or settings; only plain SELECT queries can be explained.";
  return null;
}

interface PlanNode { "Node Type": string; "Relation Name"?: string; "Plan Rows"?: number; "Total Cost"?: number; Plans?: PlanNode[] }

function walk(node: PlanNode, out: PlanNode[] = []): PlanNode[] {
  out.push(node);
  for (const child of node.Plans ?? []) walk(child, out);
  return out;
}

/** EXPLAIN without ANALYZE: PostgreSQL plans the query but never runs it. */
export async function explainQuery(db: PostgresSource, sql: string, cfg: Config): Promise<CheckResult> {
  const reason = refuseReason(sql);
  if (reason) throw new Error(reason);
  const body = sql.trim().replace(/;\s*$/, "");
  let rows: Array<{ "QUERY PLAN": unknown }>;
  try {
    rows = await db.query<{ "QUERY PLAN": unknown }>(`EXPLAIN (FORMAT JSON) ${body}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/permission denied/i.test(msg))
      throw new Error(`${msg}. Planning a query needs SELECT on its tables; grant it only on the tables you want explainable (see README), or leave explain_query off.`);
    throw err;
  }
  const plan = (rows[0]["QUERY PLAN"] as Array<{ Plan: PlanNode }>)[0].Plan;
  const nodes = walk(plan);
  const findings: Finding[] = [];
  for (const node of nodes)
    if (node["Node Type"] === "Seq Scan" && (node["Plan Rows"] ?? 0) >= 100_000)
      findings.push({ severity: "warning", message: `The plan reads all of ${node["Relation Name"]} (about ${node["Plan Rows"]!.toLocaleString("en-US")} rows) with a full scan; an index on the filter columns may help.` });
  if (!findings.length) findings.push({ severity: "ok", message: "No large full-table scans in this plan." });
  return {
    id: "explain_query", title: "Query plan (not executed)",
    summary: `Top step ${plan["Node Type"]}, estimated cost ${plan["Total Cost"]}, about ${plan["Plan Rows"]} rows.`,
    findings,
    rows: nodes.map((x) => ({ step: x["Node Type"], table: x["Relation Name"] ?? null, estimated_rows: x["Plan Rows"] ?? null, cost: x["Total Cost"] ?? null })).slice(0, cfg.maxRows),
    notes: ["The query was only planned, never run. Estimates come from table statistics; run ANALYZE yourself if they look far off."],
  };
}
