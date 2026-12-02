import type { QueryTextMode } from "./config.js";

/**
 * Query text can carry customer data in its literals (emails, names, card numbers).
 * Masking replaces every string and number literal with "?" so the shape of the
 * statement stays readable for tuning, but the values never reach the AI.
 */
export function maskSql(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    // dollar-quoted strings: $$...$$ or $tag$...$tag$
    const dollar = /^\$[A-Za-z_]*\$/.exec(sql.slice(i));
    if (dollar) {
      const tag = dollar[0];
      const end = sql.indexOf(tag, i + tag.length);
      out += "?";
      i = end === -1 ? sql.length : end + tag.length;
      continue;
    }
    // quoted strings, with '' escapes and optional E prefix already copied
    if (ch === "'") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "\\" && j + 1 < sql.length) { j += 2; continue; }
        if (sql[j] === "'") { if (sql[j + 1] === "'") { j += 2; continue; } break; }
        j++;
      }
      out += "?";
      i = j + 1;
      continue;
    }
    // quoted identifiers stay as they are
    if (ch === '"') {
      const end = sql.indexOf('"', i + 1);
      const stop = end === -1 ? sql.length : end + 1;
      out += sql.slice(i, stop);
      i = stop;
      continue;
    }
    // numbers that are not part of an identifier or a $1 placeholder
    if (/[0-9]/.test(ch) && !/[A-Za-z0-9_$.]/.test(sql[i - 1] ?? "")) {
      let j = i;
      while (j < sql.length && /[0-9.eE]/.test(sql[j])) j++;
      out += "?";
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Applies the configured query-text policy and keeps it short. */
export function showQuery(sql: unknown, mode: QueryTextMode, max = 300): string | undefined {
  if (mode === "off" || typeof sql !== "string") return undefined;
  const text = (mode === "masked" ? maskSql(sql) : sql).replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max) + "…" : text;
}
