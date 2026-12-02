import fs from "node:fs";
import path from "node:path";

/** Appends one line per tool call: what was asked, how long it took, whether it worked. */
export class AuditLog {
  constructor(private file: string | null) {
    if (file) fs.mkdirSync(path.dirname(file), { recursive: true });
  }

  write(entry: Record<string, unknown>): void {
    if (!this.file) return;
    try {
      fs.appendFileSync(this.file, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
    } catch {
      // auditing must never break a health check
    }
  }
}
