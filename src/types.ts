export type Severity = "critical" | "warning" | "info" | "ok";

/** One thing a DBA would point out, in plain words. */
export interface Finding {
  severity: Severity;
  message: string;
}

/** What every check returns: a one-line summary, findings, and the rows behind them. */
export interface CheckResult {
  id: string;
  title: string;
  summary: string;
  findings: Finding[];
  rows: Record<string, unknown>[];
  notes?: string[];
}

export const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, warning: 1, info: 2, ok: 3 };
