#!/usr/bin/env node
import fs from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AuditLog } from "./audit.js";
import { loadConfig, missingConnection } from "./config.js";
import { createEngine } from "./engine.js";
import { formatReport } from "./report.js";
import { buildServer, runAll } from "./server.js";

const version = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version as string;

const HELP = `dba-checkup-mcp ${version}
Read-only PostgreSQL and Oracle health checks for AI assistants (Model Context Protocol, stdio).

Usage:
  dba-checkup-mcp            run as an MCP server (what Claude Desktop, Claude Code and other MCP clients start)
  dba-checkup-mcp --report   print one health report and exit (exit code 2 = critical, 3 = a check could not run, 1 = warnings, 0 = healthy)

Connection (from the environment only; never passed through the AI):
  DBA_CHECKUP_DATABASE_URL   postgres://monitor_login:password@host:5432/dbname   (or the standard PG* variables)
                             oracle://monitor_login:password@host:1521/SERVICE_NAME
  DBA_CHECKUP_ORACLE_CONNECT_STRING, DBA_CHECKUP_ORACLE_USER, DBA_CHECKUP_ORACLE_PASSWORD
                             Oracle with a TNS alias or a full connect descriptor instead of a URL

Options:
  DBA_CHECKUP_QUERY_TEXT     masked (default) | full | off   how much statement text to show
  DBA_CHECKUP_ALLOW_EXPLAIN  1 to enable the explain_query tool (PostgreSQL; plans only, never runs the query)
  DBA_CHECKUP_MAX_ROWS       rows per check (default 25, max 200)
  DBA_CHECKUP_TIMEOUT_MS     statement timeout (default 10000)
  DBA_CHECKUP_AUDIT_LOG      audit file path (default ~/.dba-checkup-mcp/audit.jsonl) or off
`;

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) { process.stdout.write(HELP); return; }
  if (args.includes("--version")) { process.stdout.write(version + "\n"); return; }

  const cfg = loadConfig();
  const missing = missingConnection(cfg);
  if (missing) {
    process.stderr.write(`dba-checkup-mcp: ${missing}\n`);
    process.exit(2);
  }
  const engine = await createEngine(cfg);
  const audit = new AuditLog(cfg.auditLog);
  if (cfg.allowExplain && !engine.explain)
    process.stderr.write(`dba-checkup-mcp: explain_query is not available for ${engine.label}; it stays off.\n`);

  if (args.includes("--report")) {
    const { results, failures } = await runAll(engine.checks);
    const report = formatReport(results, failures);
    process.stdout.write(report.text + "\n");
    audit.write({ tool: "cli --report", engine: engine.kind, ok: !failures.length, worst: report.worst });
    await engine.close();
    process.exit(report.worst === "critical" ? 2 : failures.length ? 3 : report.worst === "warning" ? 1 : 0);
  }

  const server = buildServer(cfg, engine, audit, version);
  await server.connect(new StdioServerTransport());
  const shutdown = async () => { await engine.close().catch(() => undefined); process.exit(0); };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  process.stderr.write(`dba-checkup-mcp: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(2);
});
