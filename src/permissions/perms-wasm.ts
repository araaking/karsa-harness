import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolCallInfo } from "../core/hooks";
import type { FolderMove } from "./bash-analysis";
import { actionAndResource, type DecidingStep, type Decision, type Explanation, type GuardedWrite, type PolicyContext, type Verdict } from "./policy";
import type { ConfigVerdict, Platform, Rule } from "./rules";
import type { ShellFinding, ShellSeverity } from "./shell-scan";
import type { SavedRule } from "./store";
import type { Unwrapped } from "./wrappers";

interface WasmExports {
  memory: WebAssembly.Memory;
  __wasm_call_ctors?: () => void;
  blood_alloc(size: number, align: number): number;
  blood_free(ptr: number, size: number): void;
  karsa_perms_is_compound(ptr: number, len: number): number;
  karsa_perms_is_read_only(ptr: number, len: number): number;
  karsa_perms_changes_no_file(ptr: number, len: number): number;
  karsa_perms_git_prints_content(ptr: number, len: number): number;
  karsa_perms_may_print_git_content(ptr: number, len: number): number;
  karsa_perms_redirects_git(ptr: number, len: number): number;
  karsa_perms_runs_git(ptr: number, len: number): number;
  karsa_perms_clears_estop(ptr: number, len: number): number;
  karsa_perms_mentions_secret_path(ptr: number, len: number): number;
  karsa_perms_has_scan_findings(ptr: number, len: number): number;
  karsa_perms_is_secret_path(ptr: number, len: number): number;
  karsa_perms_is_protected(ptr: number, len: number): number;
  karsa_perms_command_has_prefix(ptr: number, len: number): number;
  karsa_perms_glob_match(ptr: number, len: number): number;
  karsa_perms_compile_glob_match(ptr: number, len: number): number;
  karsa_perms_is_agent_config_path(ptr: number, len: number): number;
  karsa_perms_names_protected(ptr: number, len: number): number;
  karsa_perms_names_agent_config(ptr: number, len: number): number;
  karsa_perms_is_protected_target_resolved(ptr: number, len: number): number;
  karsa_perms_is_agent_config_target_resolved(ptr: number, len: number): number;
  karsa_perms_is_resolved_inside_cwd(ptr: number, len: number): number;
  karsa_perms_rule_matches_broad(ptr: number, len: number): number;
  karsa_perms_rule_matches_allow(ptr: number, len: number): number;
  karsa_perms_policy_session_grant_applies(ptr: number, len: number): number;
  karsa_perms_policy_guarded_write(ptr: number, len: number): number;
  karsa_perms_policy_touches_repo_config(ptr: number, len: number): number;
  karsa_perms_command_base(ptr: number, len: number, outPtr: number, outCap: number, outLenPtr: number): number;
  karsa_perms_unwrap_command(ptr: number, len: number, outPtr: number, outCap: number, outLenPtr: number): number;
  karsa_perms_tokenize(ptr: number, len: number, outPtr: number, outCap: number, outLenPtr: number): number;
  karsa_perms_extract_prefix(ptr: number, len: number, outPtr: number, outCap: number, outLenPtr: number): number;
  karsa_perms_read_only_operands(ptr: number, len: number, outPtr: number, outCap: number, outLenPtr: number): number;
  karsa_perms_listed_operands(ptr: number, len: number, outPtr: number, outCap: number, outLenPtr: number): number;
  karsa_perms_writing_text(ptr: number, len: number, outPtr: number, outCap: number, outLenPtr: number): number;
  karsa_perms_split_segments(ptr: number, len: number, outPtr: number, outCap: number, outLenPtr: number): number;
  karsa_perms_folder_moves(ptr: number, len: number, outPtr: number, outCap: number, outLenPtr: number): number;
  karsa_perms_file_words(ptr: number, len: number, outPtr: number, outCap: number, outLenPtr: number): number;
  karsa_perms_command_variants(ptr: number, len: number, outPtr: number, outCap: number, outLenPtr: number): number;
  karsa_perms_command_words(ptr: number, len: number, outPtr: number, outCap: number, outLenPtr: number): number;
  karsa_perms_hard_deny(ptr: number, len: number, outPtr: number, outCap: number, outLenPtr: number): number;
  karsa_perms_scan_bash(ptr: number, len: number, depth: number, outPtr: number, outCap: number, outLenPtr: number): number;
  karsa_perms_guarded_names(ptr: number, len: number, outPtr: number, outCap: number, outLenPtr: number): number;
  karsa_perms_normalize_path(ptr: number, len: number, outPtr: number, outCap: number, outLenPtr: number): number;
  karsa_perms_resolve_config_rules(ptr: number, len: number, outPtr: number, outCap: number, outLenPtr: number): number;
  karsa_perms_policy_decide(ptr: number, len: number, outPtr: number, outCap: number, outLenPtr: number): number;
  karsa_perms_policy_evaluate_targets(ptr: number, len: number, outPtr: number, outCap: number, outLenPtr: number): number;
  karsa_perms_policy_explain(ptr: number, len: number, outPtr: number, outCap: number, outLenPtr: number): number;
  karsa_perms_policy_saved_rule(ptr: number, len: number, outPtr: number, outCap: number, outLenPtr: number): number;
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export function hasLoneSurrogate(s: string): boolean {
  return LONE_SURROGATE.test(s);
}

interface WasmRuntime {
  exports: WasmExports;
  inPtr: number;
  inCap: number;
  outPtr: number;
  outCap: number;
  outLenPtr: number;
}

let runtime: WasmRuntime | null | undefined;
let disabledForTest = false;
let wasmPathOverride: string | undefined;

export function setPermsWasmDisabledForTest(disabled: boolean): void {
  disabledForTest = disabled;
}

export function setPermsWasmPathForTest(path: string | undefined): void {
  if (wasmPathOverride === path) return;
  wasmPathOverride = path;
  runtime = undefined;
}

export function isPermsWasmActive(): boolean {
  return getRuntime() !== null;
}

function findWasmPath(): string | undefined {
  if (wasmPathOverride !== undefined) {
    return existsSync(wasmPathOverride) ? wasmPathOverride : undefined;
  }
  const candidates = [
    join(import.meta.dir, "..", "..", "blood", "karsa_perms", "karsa_perms.wasm"),
    join(import.meta.dir, "karsa_perms.wasm"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return undefined;
}

function getRuntime(): WasmRuntime | null {
  if (disabledForTest) return null;
  if (runtime !== undefined) return runtime;
  try {
    const wasmPath = findWasmPath();
    if (!wasmPath) return (runtime = null);
    const bytes = readFileSync(wasmPath);
    const mod = new WebAssembly.Module(bytes);
    const inst = new WebAssembly.Instance(mod, {});
    const exports = inst.exports as unknown as WasmExports;
    exports.__wasm_call_ctors?.();
    const inCap = 65536;
    const outCap = 65536;
    const outLenPtr = exports.blood_alloc(4, 4) >>> 0;
    const inPtr = exports.blood_alloc(inCap, 16) >>> 0;
    const outPtr = exports.blood_alloc(outCap, 16) >>> 0;
    if (outLenPtr === 0 || inPtr === 0 || outPtr === 0) return (runtime = null);
    return (runtime = { exports, inPtr, inCap, outPtr, outCap, outLenPtr });
  } catch {
    return (runtime = null);
  }
}

function ensureInBuf(rt: WasmRuntime, needed: number): number {
  if (needed === 0) return 0;
  if (needed <= rt.inCap) return rt.inPtr;
  const newCap = Math.max(needed, rt.inCap * 2);
  const newPtr = rt.exports.blood_alloc(newCap, 16) >>> 0;
  if (newPtr === 0) throw new Error("wasm blood_alloc failed");
  rt.exports.blood_free(rt.inPtr, rt.inCap);
  rt.inPtr = newPtr;
  rt.inCap = newCap;
  return newPtr;
}

function ensureOutBuf(rt: WasmRuntime, needed: number): number {
  if (needed <= rt.outCap) return rt.outPtr;
  const newCap = Math.max(needed, rt.outCap * 2);
  const newPtr = rt.exports.blood_alloc(newCap, 16) >>> 0;
  if (newPtr === 0) throw new Error("wasm blood_alloc failed");
  rt.exports.blood_free(rt.outPtr, rt.outCap);
  rt.outPtr = newPtr;
  rt.outCap = newCap;
  return newPtr;
}

class BufWriter {
  buf: Uint8Array;
  dv: DataView;
  pos = 0;

  constructor(initial = 4096) {
    this.buf = new Uint8Array(initial);
    this.dv = new DataView(this.buf.buffer);
  }

  private ensure(extra: number): void {
    const need = this.pos + extra;
    if (need <= this.buf.length) return;
    let nextCap = this.buf.length * 2;
    while (nextCap < need) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.dv = new DataView(this.buf.buffer);
  }

  u8(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }

  bool(v: boolean): void {
    this.u8(v ? 1 : 0);
  }

  u32(v: number): void {
    this.ensure(4);
    this.dv.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  str(s: string): void {
    if (hasLoneSurrogate(s)) throw new LoneSurrogateError();
    if (s.length === 0) {
      this.u32(0);
      return;
    }
    const maxUtf8 = s.length * 3;
    this.ensure(4 + maxUtf8);
    const res = enc.encodeInto(s, this.buf.subarray(this.pos + 4));
    this.dv.setUint32(this.pos, res.written >>> 0, true);
    this.pos += 4 + res.written;
  }

  optStr(s: string | undefined): void {
    if (s === undefined) {
      this.u8(0);
    } else {
      this.u8(1);
      this.str(s);
    }
  }

  strs(xs: readonly string[]): void {
    this.u32(xs.length);
    for (const x of xs) this.str(x);
  }

  optStrs(xs: readonly (string | undefined)[]): void {
    this.u32(xs.length);
    for (const x of xs) this.optStr(x);
  }

  platform(p: Platform): void {
    this.u8(p === "win32" ? 1 : 0);
  }

  rule(r: Rule): void {
    this.str(r.action);
    this.str(r.resource);
    this.u8(r.effect === "allow" ? 0 : r.effect === "deny" ? 1 : 2);
  }

  rules(rs: readonly Rule[]): void {
    this.u32(rs.length);
    for (const r of rs) this.rule(r);
  }

  savedRules(rs: readonly SavedRule[]): void {
    this.u32(rs.length);
    for (const r of rs) {
      switch (r.kind) {
        case "bash_prefix":
          this.u8(0);
          this.str(r.prefix);
          break;
        case "tool":
          this.u8(1);
          this.str(r.tool);
          break;
        case "tool_resource":
          this.u8(2);
          this.str(r.tool);
          this.str(r.resource);
          break;
        case "tool_in_cwd":
          this.u8(3);
          this.str(r.tool);
          this.str(r.cwd);
          break;
      }
    }
  }

  policyCall(call: ToolCallInfo): void {
    const { action, resource } = actionAndResource(call);
    const delegate = call.describe?.delegate;
    this.str(call.name);
    this.str(action);
    this.str(resource);
    this.bool(call.describe !== undefined);
    this.bool(call.describe?.destructive === true);
    this.bool(isGuardedSkillCallRaw(call.name, call.args));
    this.bool(delegate !== undefined);
    this.str(delegate?.name ?? "");
    this.bool(delegate ? isGuardedSkillCallRaw(delegate.name, delegate.args) : false);
    this.bool(delegate?.irreversible === true);
    this.bool(delegate?.readOnly === true);
  }

  hostFacts(h: HostFactsInput): void {
    this.optStr(h.realCwd);
    this.optStr(h.realResource);
    this.optStrs(h.realAdditionalCwds);
    this.strs(h.realizedRulePatterns);
    this.optStrs(h.realSavedCwds);
    this.strs(h.guardedBashPaths);
    this.u32(h.bashLinks.length);
    for (const l of h.bashLinks) {
      this.str(l.word);
      this.str(l.source);
      this.optStr(l.target);
    }
    this.u32(h.bashOpFacts.length);
    for (const op of h.bashOpFacts) {
      this.str(op.operand);
      this.optStr(op.realTarget);
      this.bool(op.isDir);
    }
    this.str(h.candidateAllowRealized);
  }

  policyConfig(ctx: PolicyContext): void {
    this.str(ctx.cwd);
    this.strs(ctx.additionalCwds ?? []);
    this.platform(ctx.platform);
    this.rules(ctx.rules);
    this.strs(ctx.allow);
    this.bool(ctx.allowAll);
    this.savedRules(ctx.saved);
    this.strs([...ctx.irreversibleTools]);
    this.strs([...ctx.defaultAllowTools]);
    this.strs([...ctx.knownTools]);
    this.strs([...(ctx.readOnlyTools ?? [])]);
    this.bool(ctx.planMode === true);
    const pm = ctx.permissionMode;
    this.u8(pm === undefined ? 0 : pm === "strict" ? 1 : pm === "ask" ? 2 : pm === "auto-edit" ? 3 : 4);
    this.strs([...(ctx.sessionGrants ?? [])]);
    this.bool(ctx.repoConfigTouched === true);
    this.bool(ctx.repoExecConfig === true);
    this.bool(ctx.gitContentSafe === true);
    this.strs(ctx.instructionFiles ?? []);
    const cm = ctx.customMode;
    this.bool(cm !== undefined);
    if (cm !== undefined) {
      this.bool(cm.groups !== undefined);
      if (cm.groups !== undefined) this.strs(cm.groups);
      this.bool(cm.editGlobs !== undefined);
      if (cm.editGlobs !== undefined) this.strs(cm.editGlobs);
    }
  }

  bytes(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
}

class LoneSurrogateError extends Error {}

function isGuardedSkillCallRaw(name: string, argsObj: unknown): boolean {
  if (name !== "skill_manage") return false;
  const args = (typeof argsObj === "object" && argsObj !== null ? argsObj : {}) as Record<string, unknown>;
  return args.action === "delete" || args.action === "import_url";
}

class BufReader {
  u8v: Uint8Array;
  dv: DataView;
  pos: number;

  constructor(buf: ArrayBuffer, start: number) {
    this.u8v = new Uint8Array(buf);
    this.dv = new DataView(buf);
    this.pos = start;
  }

  u8(): number {
    return this.u8v[this.pos++]!;
  }

  bool(): boolean {
    return this.u8() !== 0;
  }

  u32(): number {
    const v = this.dv.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  str(): string {
    const len = this.u32();
    const s = dec.decode(this.u8v.subarray(this.pos, this.pos + len));
    this.pos += len;
    return s;
  }

  optStr(): string | undefined {
    return this.u8() === 0 ? undefined : this.str();
  }

  strs(): string[] {
    const n = this.u32();
    const out: string[] = new Array(n);
    for (let i = 0; i < n; i++) out[i] = this.str();
    return out;
  }

  optStrs(): string[] | null {
    return this.u8() === 0 ? null : this.strs();
  }

  rule(): Rule {
    const action = this.str();
    const resource = this.str();
    const e = this.u8();
    if (e !== 0 && e !== 1 && e !== 2) throw new Error(`invalid wasm rule effect tag: ${e}`);
    const effect = e === 0 ? "allow" : e === 1 ? "deny" : "ask";
    return { action, resource, effect };
  }

  verdict(): Verdict {
    const kind = this.u8();
    if (kind === 0) {
      const s = this.u8();
      if (s !== 0 && s !== 1 && s !== 2 && s !== 3) throw new Error(`invalid wasm allow step tag: ${s}`);
      const step = s === 0 ? "explicit" : s === 1 ? "saved" : s === 2 ? "session" : "builtin";
      return { kind: "allow", step };
    }
    if (kind === 1) {
      return { kind: "deny", reason: this.str() };
    }
    if (kind !== 2) throw new Error(`invalid wasm verdict tag: ${kind}`);
    const byRule = this.bool();
    const reason = this.optStr();
    return {
      kind: "ask",
      ...(byRule ? { byRule: true as const } : {}),
      ...(reason !== undefined ? { reason } : {}),
    };
  }

  decision(): Decision {
    const verdict = this.verdict();
    const stepIdx = this.u8();
    const step = STEP_NAMES[stepIdx];
    if (step === undefined) throw new Error(`invalid wasm decision step tag: ${stepIdx}`);
    const hasRule = this.bool();
    const rule = hasRule ? this.rule() : undefined;
    return { verdict, step, ...(rule ? { rule } : {}) };
  }

  savedRule(): SavedRule | null {
    const present = this.u8();
    if (present === 0) return null;
    if (present !== 1) throw new Error(`invalid wasm option tag: ${present}`);
    const kind = this.u8();
    if (kind === 0) return { kind: "bash_prefix", prefix: this.str() };
    if (kind === 1) return { kind: "tool", tool: this.str() };
    if (kind === 2) return { kind: "tool_resource", tool: this.str(), resource: this.str() };
    if (kind === 3) return { kind: "tool_in_cwd", tool: this.str(), cwd: this.str() };
    throw new Error(`invalid wasm saved rule tag: ${kind}`);
  }
}

const STEP_NAMES: readonly DecidingStep[] = [
  "hard-deny",
  "shell-scan",
  "plan-mode",
  "config-rule",
  "allow-flag",
  "mode",
  "saved-rule",
  "session-grant",
  "built-in",
  "default-tool",
  "default",
];

function writeRawBytes(rt: WasmRuntime, raw: Uint8Array): [number, number] {
  if (raw.length === 0) return [0, 0];
  const ptr = ensureInBuf(rt, raw.length);
  new Uint8Array(rt.exports.memory.buffer).set(raw, ptr);
  return [ptr, raw.length];
}

function callStrBool(fn: keyof WasmExports, s: string): boolean | undefined {
  if (hasLoneSurrogate(s)) return undefined;
  const rt = getRuntime();
  if (!rt) return undefined;
  try {
    const raw = enc.encode(s);
    const [ptr, len] = writeRawBytes(rt, raw);
    const res = (rt.exports[fn] as (p: number, l: number) => number)(ptr, len);
    if (res === 1) return true;
    if (res === 0) return false;
    return undefined;
  } catch (e) {
    if (e instanceof WebAssembly.RuntimeError) runtime = null;
    return undefined;
  }
}

function callBufBool(fn: keyof WasmExports, fill: (w: BufWriter) => void): boolean | undefined {
  const rt = getRuntime();
  if (!rt) return undefined;
  try {
    const w = new BufWriter();
    fill(w);
    const [ptr, len] = writeRawBytes(rt, w.bytes());
    const res = (rt.exports[fn] as (p: number, l: number) => number)(ptr, len);
    if (res === 1) return true;
    if (res === 0) return false;
    return undefined;
  } catch (e) {
    if (e instanceof LoneSurrogateError) return undefined;
    if (e instanceof WebAssembly.RuntimeError) runtime = null;
    return undefined;
  }
}

function callBufI32(fn: keyof WasmExports, fill: (w: BufWriter) => void): number | undefined {
  const rt = getRuntime();
  if (!rt) return undefined;
  try {
    const w = new BufWriter();
    fill(w);
    const [ptr, len] = writeRawBytes(rt, w.bytes());
    const res = (rt.exports[fn] as (p: number, l: number) => number)(ptr, len);
    if (res < 0) return undefined;
    return res;
  } catch (e) {
    if (e instanceof LoneSurrogateError) return undefined;
    if (e instanceof WebAssembly.RuntimeError) runtime = null;
    return undefined;
  }
}

function callStrOut<T>(fn: keyof WasmExports, s: string, read: (r: BufReader) => T): { value: T } | undefined {
  if (hasLoneSurrogate(s)) return undefined;
  const rt = getRuntime();
  if (!rt) return undefined;
  try {
    const raw = enc.encode(s);
    const [ptr, len] = writeRawBytes(rt, raw);
    const caller = rt.exports[fn] as (p: number, l: number, op: number, oc: number, olp: number) => number;
    let status = caller(ptr, len, rt.outPtr, rt.outCap, rt.outLenPtr);
    if (status === 1) {
      const needed = new DataView(rt.exports.memory.buffer).getUint32(rt.outLenPtr, true);
      const outPtr = ensureOutBuf(rt, needed);
      status = caller(ptr, len, outPtr, rt.outCap, rt.outLenPtr);
    }
    if (status !== 0) return undefined;
    return { value: read(new BufReader(rt.exports.memory.buffer, rt.outPtr)) };
  } catch (e) {
    if (e instanceof WebAssembly.RuntimeError) runtime = null;
    return undefined;
  }
}

function callBufOut<T>(fn: keyof WasmExports, fill: (w: BufWriter) => void, read: (r: BufReader) => T): { value: T } | undefined {
  const rt = getRuntime();
  if (!rt) return undefined;
  try {
    const w = new BufWriter();
    fill(w);
    const [ptr, len] = writeRawBytes(rt, w.bytes());
    const caller = rt.exports[fn] as (p: number, l: number, op: number, oc: number, olp: number) => number;
    let status = caller(ptr, len, rt.outPtr, rt.outCap, rt.outLenPtr);
    if (status === 1) {
      const needed = new DataView(rt.exports.memory.buffer).getUint32(rt.outLenPtr, true);
      const outPtr = ensureOutBuf(rt, needed);
      status = caller(ptr, len, outPtr, rt.outCap, rt.outLenPtr);
    }
    if (status !== 0) return undefined;
    return { value: read(new BufReader(rt.exports.memory.buffer, rt.outPtr)) };
  } catch (e) {
    if (e instanceof LoneSurrogateError) return undefined;
    if (e instanceof WebAssembly.RuntimeError) runtime = null;
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Public typed wrappers for each Karsa permission module
// ---------------------------------------------------------------------------

export function wasmCommandBase(word: string): string | undefined {
  return callStrOut("karsa_perms_command_base", word, (r) => r.str())?.value;
}

export function wasmUnwrapCommand(words: readonly string[]): Unwrapped | undefined {
  return callBufOut(
    "karsa_perms_unwrap_command",
    (w) => w.strs(words),
    (r) => ({ words: r.strs(), wrappers: r.strs(), payloads: r.strs() }),
  )?.value;
}

export const wasmIsCompound = (cmd: string): boolean | undefined => callStrBool("karsa_perms_is_compound", cmd);
export const wasmIsReadOnlyCommand = (cmd: string): boolean | undefined => callStrBool("karsa_perms_is_read_only", cmd);
export const wasmChangesNoFile = (cmd: string): boolean | undefined => callStrBool("karsa_perms_changes_no_file", cmd);
export const wasmGitPrintsContent = (cmd: string): boolean | undefined => callStrBool("karsa_perms_git_prints_content", cmd);
export const wasmMayPrintGitContent = (cmd: string): boolean | undefined => callStrBool("karsa_perms_may_print_git_content", cmd);
export const wasmRedirectsGit = (cmd: string): boolean | undefined => callStrBool("karsa_perms_redirects_git", cmd);
export const wasmRunsGit = (cmd: string): boolean | undefined => callStrBool("karsa_perms_runs_git", cmd);
export const wasmClearsEstop = (cmd: string): boolean | undefined => callStrBool("karsa_perms_clears_estop", cmd);
export const wasmMentionsSecretPath = (cmd: string): boolean | undefined => callStrBool("karsa_perms_mentions_secret_path", cmd);
export const wasmHasScanFindings = (cmd: string): boolean | undefined => callStrBool("karsa_perms_has_scan_findings", cmd);
export const wasmIsSecretPath = (p: string): boolean | undefined => callStrBool("karsa_perms_is_secret_path", p);
export const wasmIsProtected = (p: string): boolean | undefined => callStrBool("karsa_perms_is_protected", p);

export function wasmCommandHasPrefix(cmd: string, prefix: string): boolean | undefined {
  return callBufBool("karsa_perms_command_has_prefix", (w) => {
    w.str(cmd);
    w.str(prefix);
  });
}

export function wasmTokenize(cmd: string): { value: string[] | null } | undefined {
  return callStrOut("karsa_perms_tokenize", cmd, (r) => r.optStrs());
}

export function wasmExtractPrefix(cmd: string): { value: string[] | null } | undefined {
  return callStrOut("karsa_perms_extract_prefix", cmd, (r) => r.optStrs());
}

export function wasmReadOnlyOperands(cmd: string): { value: string[] | undefined } | undefined {
  return callStrOut("karsa_perms_read_only_operands", cmd, (r) => r.optStrs() ?? undefined);
}

export function wasmListedOperands(cmd: string): { value: string[] | undefined } | undefined {
  return callStrOut("karsa_perms_listed_operands", cmd, (r) => r.optStrs() ?? undefined);
}

export function wasmWritingText(cmd: string): string | undefined {
  return callStrOut("karsa_perms_writing_text", cmd, (r) => r.str())?.value;
}

export function wasmSplitSegments(cmd: string): string[] | undefined {
  return callStrOut("karsa_perms_split_segments", cmd, (r) => r.strs())?.value;
}

export function wasmFolderMoves(cmd: string): FolderMove[] | undefined {
  return callStrOut("karsa_perms_folder_moves", cmd, (r) => {
    const n = r.u32();
    const out: FolderMove[] = [];
    for (let i = 0; i < n; i++) {
      const cd = r.bool();
      const to = r.optStrs();
      out.push({ cd, ...(to !== null ? { to } : {}) });
    }
    return out;
  })?.value;
}

export function wasmFileWords(cmd: string): string[] | undefined {
  return callStrOut("karsa_perms_file_words", cmd, (r) => r.strs())?.value;
}

export function wasmCommandVariants(cmd: string): string[] | undefined {
  return callStrOut("karsa_perms_command_variants", cmd, (r) => r.strs())?.value;
}

export function wasmCommandWords(cmd: string): string[] | undefined {
  return callStrOut("karsa_perms_command_words", cmd, (r) => r.strs())?.value;
}

export function wasmHardDeny(cmd: string): { value: string | null } | undefined {
  return callStrOut("karsa_perms_hard_deny", cmd, (r) => r.optStr() ?? null);
}

export function wasmScanBash(cmd: string, depth: number): ShellFinding[] | undefined {
  if (hasLoneSurrogate(cmd)) return undefined;
  const rt = getRuntime();
  if (!rt) return undefined;
  try {
    const raw = enc.encode(cmd);
    const [ptr, len] = writeRawBytes(rt, raw);
    let status = rt.exports.karsa_perms_scan_bash(ptr, len, depth >>> 0, rt.outPtr, rt.outCap, rt.outLenPtr);
    if (status === 1) {
      const needed = new DataView(rt.exports.memory.buffer).getUint32(rt.outLenPtr, true);
      const outPtr = ensureOutBuf(rt, needed);
      status = rt.exports.karsa_perms_scan_bash(ptr, len, depth >>> 0, outPtr, rt.outCap, rt.outLenPtr);
    }
    if (status !== 0) return undefined;
    const r = new BufReader(rt.exports.memory.buffer, rt.outPtr);
    const n = r.u32();
    const out: ShellFinding[] = [];
    for (let i = 0; i < n; i++) {
      const rule = r.str();
      const sevTag = r.u8();
      if (sevTag !== 0 && sevTag !== 1) return undefined;
      const sev: ShellSeverity = sevTag === 0 ? "block" : "warn";
      const detail = r.str();
      out.push({ rule, severity: sev, detail });
    }
    return out;
  } catch (e) {
    if (e instanceof WebAssembly.RuntimeError) runtime = null;
    return undefined;
  }
}

export function wasmGlobMatch(pattern: string, text: string, ignoreCase: boolean): boolean | undefined {
  return callBufBool("karsa_perms_glob_match", (w) => {
    w.str(pattern);
    w.str(text);
    w.bool(ignoreCase);
  });
}

export function wasmCompileGlobMatch(pattern: string, text: string): boolean | undefined {
  return callBufBool("karsa_perms_compile_glob_match", (w) => {
    w.str(pattern);
    w.str(text);
  });
}

export function wasmIsAgentConfigPath(p: string, instructionNames: readonly string[]): boolean | undefined {
  return callBufBool("karsa_perms_is_agent_config_path", (w) => {
    w.str(p);
    w.strs(instructionNames);
  });
}

export function wasmNamesProtected(file: string, cwd: string, platform: Platform): boolean | undefined {
  return callBufBool("karsa_perms_names_protected", (w) => {
    w.str(file);
    w.str(cwd);
    w.platform(platform);
  });
}

export function wasmNamesAgentConfig(file: string, cwd: string, platform: Platform, names: readonly string[]): boolean | undefined {
  return callBufBool("karsa_perms_names_agent_config", (w) => {
    w.str(file);
    w.str(cwd);
    w.platform(platform);
    w.strs(names);
  });
}

export function wasmIsProtectedTargetResolved(
  resource: string,
  cwd: string,
  platform: Platform,
  realBase: string | undefined,
  realFull: string | undefined,
): boolean | undefined {
  return callBufBool("karsa_perms_is_protected_target_resolved", (w) => {
    w.str(resource);
    w.str(cwd);
    w.platform(platform);
    w.optStr(realBase);
    w.optStr(realFull);
  });
}

export function wasmIsAgentConfigTargetResolved(
  resource: string,
  cwd: string,
  platform: Platform,
  realBase: string | undefined,
  realFull: string | undefined,
  names: readonly string[],
): boolean | undefined {
  return callBufBool("karsa_perms_is_agent_config_target_resolved", (w) => {
    w.str(resource);
    w.str(cwd);
    w.platform(platform);
    w.optStr(realBase);
    w.optStr(realFull);
    w.strs(names);
  });
}

export function wasmGuardedNames(names: readonly string[]): string[] | undefined {
  return callBufOut(
    "karsa_perms_guarded_names",
    (w) => w.strs(names),
    (r) => r.strs(),
  )?.value;
}

export function wasmIsResolvedInsideCwd(base: string, full: string, platform: Platform): boolean | undefined {
  return callBufBool("karsa_perms_is_resolved_inside_cwd", (w) => {
    w.str(base);
    w.str(full);
    w.platform(platform);
  });
}

export function wasmNormalizePath(target: string, cwd: string, platform: Platform): string | undefined {
  return callBufOut(
    "karsa_perms_normalize_path",
    (w) => {
      w.str(target);
      w.str(cwd);
      w.platform(platform);
    },
    (r) => r.str(),
  )?.value;
}

export function wasmRuleMatchesBroad(
  rule: Rule,
  realizedPattern: string,
  action: string,
  resource: string,
  cwd: string,
  platform: Platform,
  realResource: string | undefined,
  toolName: string | undefined,
): boolean | undefined {
  return callBufBool("karsa_perms_rule_matches_broad", (w) => {
    w.rule(rule);
    w.str(realizedPattern);
    w.str(action);
    w.str(resource);
    w.str(cwd);
    w.platform(platform);
    w.optStr(realResource);
    w.optStr(toolName);
  });
}

export function wasmRuleMatchesAllow(
  rule: Rule,
  realizedPattern: string,
  action: string,
  resource: string,
  cwd: string,
  platform: Platform,
  realResource: string | undefined,
  toolName: string | undefined,
): boolean | undefined {
  return callBufBool("karsa_perms_rule_matches_allow", (w) => {
    w.rule(rule);
    w.str(realizedPattern);
    w.str(action);
    w.str(resource);
    w.str(cwd);
    w.platform(platform);
    w.optStr(realResource);
    w.optStr(toolName);
  });
}

export function wasmResolveConfigRules(
  rules: readonly Rule[],
  realResource: string | undefined,
  realizedPatterns: readonly string[],
  action: string,
  resource: string,
  cwd: string,
  platform: Platform,
  exactAction: string | undefined,
  toolName: string | undefined,
): { value: ConfigVerdict | undefined } | undefined {
  return callBufOut(
    "karsa_perms_resolve_config_rules",
    (w) => {
      w.rules(rules);
      w.optStr(realResource);
      w.strs(realizedPatterns);
      w.str(action);
      w.str(resource);
      w.str(cwd);
      w.platform(platform);
      w.optStr(exactAction);
      w.optStr(toolName);
    },
    (r) => {
      const present = r.u8();
      if (present === 0) return undefined;
      if (present !== 1) throw new Error(`invalid wasm option tag: ${present}`);
      const e = r.u8();
      if (e !== 0 && e !== 1 && e !== 2) throw new Error(`invalid wasm rule effect tag: ${e}`);
      const effect = e === 0 ? "allow" : e === 1 ? "deny" : "ask";
      return { effect, rule: r.rule() };
    },
  );
}

export interface HostFactsInput {
  realCwd: string | undefined;
  realResource: string | undefined;
  realAdditionalCwds: (string | undefined)[];
  realizedRulePatterns: string[];
  realSavedCwds: (string | undefined)[];
  guardedBashPaths: string[];
  bashLinks: { word: string; source: string; target?: string }[];
  bashOpFacts: { operand: string; realTarget: string | undefined; isDir: boolean }[];
  candidateAllowRealized: string;
}

export function wasmPolicyDecide(call: ToolCallInfo, ctx: PolicyContext, host: HostFactsInput): Decision | undefined {
  return callBufOut(
    "karsa_perms_policy_decide",
    (w) => {
      w.policyCall(call);
      w.policyConfig(ctx);
      w.hostFacts(host);
    },
    (r) => r.decision(),
  )?.value;
}

export function wasmPolicyEvaluateTargets(
  targets: readonly ToolCallInfo[],
  ctx: PolicyContext,
  hosts: readonly HostFactsInput[],
): Verdict | undefined {
  return callBufOut(
    "karsa_perms_policy_evaluate_targets",
    (w) => {
      w.u32(targets.length);
      for (const t of targets) w.policyCall(t);
      w.policyConfig(ctx);
      w.u32(hosts.length);
      for (const h of hosts) w.hostFacts(h);
    },
    (r) => r.verdict(),
  )?.value;
}

export function wasmPolicyExplain(
  call: ToolCallInfo,
  targets: readonly ToolCallInfo[],
  ctx: PolicyContext,
  host: HostFactsInput,
  targetHosts: readonly HostFactsInput[],
): Explanation | undefined {
  return callBufOut(
    "karsa_perms_policy_explain",
    (w) => {
      w.policyCall(call);
      w.u32(targets.length);
      for (const t of targets) w.policyCall(t);
      w.policyConfig(ctx);
      w.hostFacts(host);
      w.u32(targetHosts.length);
      for (const h of targetHosts) w.hostFacts(h);
    },
    (r) => {
      const decision = r.decision();
      const allowWith = r.optStr();
      return { ...decision, ...(allowWith !== undefined ? { allowWith } : {}) };
    },
  )?.value;
}

export function wasmPolicySavedRule(
  call: ToolCallInfo,
  ctx: PolicyContext,
  host: HostFactsInput,
): { value: SavedRule | null } | undefined {
  return callBufOut(
    "karsa_perms_policy_saved_rule",
    (w) => {
      w.policyCall(call);
      w.policyConfig(ctx);
      w.hostFacts(host);
    },
    (r) => r.savedRule(),
  );
}

export function wasmPolicySessionGrantApplies(
  call: ToolCallInfo,
  ctx: PolicyContext,
  host: HostFactsInput,
): boolean | undefined {
  return callBufBool("karsa_perms_policy_session_grant_applies", (w) => {
    w.policyCall(call);
    w.policyConfig(ctx);
    w.hostFacts(host);
  });
}

export function wasmPolicyGuardedWrite(
  call: ToolCallInfo,
  ctx: PolicyContext,
  host: HostFactsInput,
): { value: GuardedWrite | undefined } | undefined {
  const code = callBufI32("karsa_perms_policy_guarded_write", (w) => {
    w.policyCall(call);
    w.policyConfig(ctx);
    w.hostFacts(host);
  });
  if (code === 0) return { value: undefined };
  if (code === 1) return { value: "protected" };
  if (code === 2) return { value: "agent-config" };
  return undefined;
}

export function wasmPolicyTouchesRepoConfig(
  call: ToolCallInfo,
  cwd: string,
  platform: Platform,
  host: HostFactsInput,
): boolean | undefined {
  return callBufBool("karsa_perms_policy_touches_repo_config", (w) => {
    w.policyCall(call);
    w.str(cwd);
    w.platform(platform);
    w.hostFacts(host);
  });
}
