import type { Check } from "../types";

/** Parses `[pass|FAIL|skip] name: detail` lines from `ingatan doctor`; other lines are ignored. */
export function parseDoctorOutput(output: string): Check[] {
  const checks: Check[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const m = /^\s*\[(pass|warn|fail|skip)\]\s+([^:]+?)\s*(?::\s*(.*))?$/i.exec(raw);
    if (!m) continue;
    checks.push({
      name: m[2] ?? "",
      status: (m[1] ?? "").toLowerCase() as Check["status"],
      detail: (m[3] ?? "").trim(),
    });
  }
  return checks;
}
