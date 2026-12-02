#!/usr/bin/env node
import fs from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AuditLog } from "./audit.js";
import { loadConfig } from "./config.js";
import { PostgresSource } from "./postgres/source.js";
import { formatReport } from "./report.js";
import { buildServer, runAll } from "./server.js";

const version = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version as string;

const HELP = `dba-checkup-mcp ${version}
Read-only PostgreSQL health checks for AI assistants (Model Context Protocol, stdio).

Usage:
  dba-checkup-mcp            run as an MCP server (what Claude Desktop, Claude Code and other MCP clients start)
  dba-checkup-mcp --report   print one health report and exit (exit code 2 = critical, 1 = warnings, 0 = healthy)

Connection (from the environment only; never passed through the AI):
  DBA_CHECKUP_DATABASE_URL   postgres://monitor_login:password@host:5432/dbname   (or the standard PG* variables)

Options:
  DBA_CHECKUP_QUERY_TEXT     masked (default) | full | off   how much statement text to show
  DBA_CHECKUP_ALLOW_EXPLAIN  1 to enable the explain_query tool (plans only, never runs the query)
  DBA_CHECKUP_MAX_ROWS       rows per check (default 25, max 200)
  DBA_CHECKUP_TIMEOUT_MS     statement timeout (default 10000)
  DBA_CHECKUP_AUDIT_LOG      audit file path (default ~/.dba-checkup-mcp/audit.jsonl) or off
`;

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) { process.stdout.write(HELP); return; }
  if (args.includes("--version")) { process.stdout.write(version + "\n"); return; }

  const cfg = loadConfig();
  if (!cfg.connectionString && !process.env.PGHOST && !process.env.PGDATABASE) {
    process.stderr.write("dba-checkup-mcp: set DBA_CHECKUP_DATABASE_URL (or the PG* variables) to a read-only monitoring login.\n");
    process.exit(2);
  }
  const db = new PostgresSource(cfg);
  const audit = new AuditLog(cfg.auditLog);

  if (args.includes("--report")) {
    const { results, failures } = await runAll(db, cfg);
    const report = formatReport(results, failures);
    process.stdout.write(report.text + "\n");
    audit.write({ tool: "cli --report", ok: !failures.length, worst: report.worst });
    await db.close();
    process.exit(report.worst === "critical" ? 2 : report.worst === "warning" ? 1 : 0);
  }

  const server = buildServer(cfg, db, audit, version);
  await server.connect(new StdioServerTransport());
  const shutdown = async () => { await db.close().catch(() => undefined); process.exit(0); };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  process.stderr.write(`dba-checkup-mcp: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(2);
});
