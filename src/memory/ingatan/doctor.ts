import type { Check } from "../types";

/**
 * Checks of `ingatan doctor` that Karsa really depends on: when one of these FAILs, memory cannot work and
 * setup stops (and `karsa doctor` reports a failure). This is the ONLY place that lists them.
 *
 * Every other check is about something Karsa does not use: `capture` is the hook-based capture of OTHER
 * harnesses (Karsa records episodes itself through `ingatan episode capture`), and `embeddings`, `tokens`,
 * `trigram`, `fts secure-delete` and any check a future ingatan adds are not needed either. A failure of
 * those is a warning only. The MCP smoke test (`recall` and `remember` offered by `ingatan serve`) stays
 * the real hard gate.
 */
export const CRITICAL_DOCTOR_CHECKS: readonly string[] = ["python", "fts5", "config", "data folder"];

/** `database personal`, `database global`, ...: any check whose name starts with `database`. */
const CRITICAL_PREFIX = "database";

export function isCriticalCheck(name: string): boolean {
  const n = name.trim().toLowerCase();
  return CRITICAL_DOCTOR_CHECKS.includes(n) || n === CRITICAL_PREFIX || n.startsWith(`${CRITICAL_PREFIX} `);
}

/**
 * Parses `[pass|warn|fail|skip] name: detail` lines from `ingatan doctor`. Indented lines after a check
 * line are its continuation: they are appended to its detail (one per line). Other lines are ignored.
 */
export function parseDoctorOutput(output: string): Check[] {
  const checks: Check[] = [];
  let last: Check | undefined;
  for (const raw of output.split(/\r?\n/)) {
    const m = /^\s*\[(pass|warn|fail|skip)\]\s+([^:]+?)\s*(?::\s*(.*))?$/i.exec(raw);
    if (m) {
      last = {
        name: m[2] ?? "",
        status: (m[1] ?? "").toLowerCase() as Check["status"],
        detail: (m[3] ?? "").trim(),
      };
      checks.push(last);
      continue;
    }
    if (last && /^\s+\S/.test(raw)) {
      last.detail = last.detail === "" ? raw.trim() : `${last.detail}\n${raw.trim()}`;
    } else {
      last = undefined; // a blank or unindented line (summary) ends the block
    }
  }
  return checks;
}

export interface DoctorVerdict {
  /** Checks as Karsa reports them: a FAIL of a check Karsa does not need is turned into `warn`. */
  checks: Check[];
  /** Names of the checks that failed in ingatan but do not concern Karsa. */
  ignored: string[];
  /** Why memory cannot work (a critical check failed, or the doctor gave no usable answer); undefined when fine. */
  blocking: string | undefined;
}

export function judgeDoctor(checks: readonly Check[], code: number | null, raw: string): DoctorVerdict {
  const ignored: string[] = [];
  const out: Check[] = checks.map((c) => {
    if (c.status === "fail" && !isCriticalCheck(c.name)) {
      ignored.push(c.name);
      return { ...c, status: "warn" };
    }
    return c;
  });
  const criticalFailed = out.filter((c) => c.status === "fail");
  if (criticalFailed.length > 0) {
    return { checks: out, ignored, blocking: `ingatan doctor reported problems (exit ${code}): ${criticalFailed.map((c) => c.name).join(", ")}.` };
  }
  // A non-zero exit that is explained by ignored checks only is fine; an unexplained one is not.
  if (code !== 0 && ignored.length === 0) {
    return { checks: out, ignored, blocking: `ingatan doctor reported problems (exit ${code}).${checks.length === 0 ? ` ${raw}` : ""}` };
  }
  return { checks: out, ignored, blocking: undefined };
}
