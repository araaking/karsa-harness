// Tool-argument auto-repair: arguments that are malformed in an unambiguous way (a number or boolean
// sent as a string, an array or object sent as a JSON string, `null` for an optional property) are
// fixed before the tool runs, which saves a whole model round trip per slip. Pure: nothing here
// reads the clock, the disk or the history.
//
// The rule that keeps this safe: a value is only converted when the schema position it sits in
// DECLARES the target type and does not accept the value as it is. A string that holds JSON in a
// property typed `string` is left alone; an ambiguous value is left alone too, and the tool reports
// the precise error.

import type { JsonSchema } from "../llm/types";

export interface RepairResult {
  /** The repaired arguments; the very same object when nothing changed. */
  args: Record<string, unknown>;
  /** What was changed, for logs and UIs: `["limit:string->integer", "paths:json->array"]`. */
  repairs: string[];
}

type Schema = Record<string, unknown>;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asSchema(v: unknown): Schema | undefined {
  return isObject(v) ? v : undefined;
}

/** The JSON types a schema position declares (`type`, or the union of `anyOf`/`oneOf` branches). */
function declaredTypes(schema: Schema): Set<string> {
  const out = new Set<string>();
  const t = schema.type;
  if (typeof t === "string") out.add(t);
  else if (Array.isArray(t)) for (const x of t) if (typeof x === "string") out.add(x);
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = schema[key];
    if (Array.isArray(branches)) {
      for (const b of branches) {
        const bs = asSchema(b);
        if (bs) for (const x of declaredTypes(bs)) out.add(x);
      }
    }
  }
  if (Array.isArray(schema.enum) || "const" in schema) out.add("enum");
  return out;
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

/** Whether `value` is acceptable as it is for the declared types (`integer` is also a `number`). */
function acceptsAsIs(types: Set<string>, value: unknown): boolean {
  if (types.size === 0) return true; // untyped position: anything goes
  const t = jsonTypeOf(value);
  if (types.has(t)) return true;
  if (t === "integer" && types.has("number")) return true;
  if (types.has("enum")) return true; // enums/consts are validated by the tool, never rewritten
  return false;
}

const INT_RE = /^[+-]?\d+$/;
/** No real number is this long; a longer string is left for the tool to reject. */
const MAX_NUMBER_CHARS = 64;

/** A decimal number written as text (`Number` alone would also take "", hex and "Infinity"). */
function decimalOf(text: string): number | undefined {
  if (text.length > MAX_NUMBER_CHARS || !/^[+-]?\.?\d/.test(text) || /[xob]/i.test(text)) return undefined;
  const n = Number(text);
  return Number.isFinite(n) ? n : undefined;
}

interface Repaired {
  value: unknown;
  changed: boolean;
}

/** Candidate branches of a position: the schema itself plus its anyOf/oneOf branches. */
function branchesOf(schema: Schema): Schema[] {
  const out: Schema[] = [schema];
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = schema[key];
    if (Array.isArray(branches)) for (const b of branches) {
      const bs = asSchema(b);
      if (bs) out.push(bs);
    }
  }
  return out;
}

function repairValue(schema: Schema, value: unknown, path: string, repairs: string[]): Repaired {
  const types = declaredTypes(schema);

  if (typeof value === "string" && !acceptsAsIs(types, value)) {
    const text = value.trim();
    if (types.has("integer") && INT_RE.test(text)) {
      const n = Number(text);
      if (Number.isSafeInteger(n)) {
        repairs.push(`${path}:string->integer`);
        return { value: n, changed: true };
      }
    }
    const n = types.has("number") ? decimalOf(text) : undefined;
    if (n !== undefined) {
      repairs.push(`${path}:string->number`);
      return { value: n, changed: true };
    }
    if (types.has("boolean")) {
      const lower = text.toLowerCase();
      if (lower === "true" || lower === "false") {
        repairs.push(`${path}:string->boolean`);
        return { value: lower === "true", changed: true };
      }
    }
    const wantsArray = types.has("array");
    const wantsObject = types.has("object");
    if ((wantsArray && text.startsWith("[")) || (wantsObject && text.startsWith("{"))) {
      try {
        const parsed: unknown = JSON.parse(text);
        if ((wantsArray && Array.isArray(parsed)) || (wantsObject && isObject(parsed))) {
          repairs.push(`${path}:json->${Array.isArray(parsed) ? "array" : "object"}`);
          // The parsed container may itself hold slips (a stringified array of stringified objects).
          const inner = repairValue(schema, parsed, path, repairs);
          return { value: inner.value, changed: true };
        }
      } catch {
        // not JSON: leave it, the tool reports a precise error
      }
    }
    return { value, changed: false };
  }

  if (Array.isArray(value)) {
    const items = asSchema(schema.items) ?? firstBranch(schema, (b) => asSchema(b.items));
    if (!items) return { value, changed: false };
    let out: unknown[] | undefined;
    value.forEach((el, i) => {
      const r = repairValue(items, el, `${path}[${i}]`, repairs);
      if (r.changed) {
        out ??= value.slice();
        out[i] = r.value;
      }
    });
    return out ? { value: out, changed: true } : { value, changed: false };
  }

  if (isObject(value)) {
    const target = objectSchemaFor(schema, value);
    if (target) return repairObject(target, value, path, repairs);
  }
  return { value, changed: false };
}

/** `true` / `false` when the branch's `const` / `enum` properties match or contradict `value`; undefined without any. */
function discriminated(branch: Schema, value: Record<string, unknown>): boolean | undefined {
  let found: boolean | undefined;
  for (const [key, raw] of Object.entries(asSchema(branch.properties) ?? {})) {
    const sub = asSchema(raw);
    if (!sub) continue;
    const allowed = "const" in sub ? [sub.const] : Array.isArray(sub.enum) ? sub.enum : undefined;
    if (!allowed || !(key in value)) continue;
    if (!allowed.includes(value[key])) return false;
    found = true;
  }
  return found;
}

/**
 * The object schema to repair `value` against. In a union, the branch whose discriminators match;
 * without one, only the properties exactly one branch declares (another branch may want the text as it is).
 */
function objectSchemaFor(schema: Schema, value: Record<string, unknown>): Schema | undefined {
  const branches = branchesOf(schema).filter((b) => asSchema(b.properties));
  if (branches.length <= 1) return branches[0];
  const matching = branches.find((b) => discriminated(b, value) === true);
  if (matching) return matching;
  const declared = new Map<string, Schema[]>();
  for (const b of branches) {
    for (const key of Object.keys(b.properties as Schema)) declared.set(key, [...(declared.get(key) ?? []), b]);
  }
  const only = [...declared].filter(([, owners]) => owners.length === 1);
  return {
    properties: Object.fromEntries(only.map(([key, [owner]]) => [key, (owner!.properties as Schema)[key]])),
    required: only.filter(([key, [owner]]) => Array.isArray(owner!.required) && owner!.required.includes(key)).map(([key]) => key),
  };
}

function firstBranch<T>(schema: Schema, pick: (b: Schema) => T | undefined): T | undefined {
  for (const b of branchesOf(schema)) {
    const v = pick(b);
    if (v !== undefined) return v;
  }
  return undefined;
}

function allowsNull(schema: Schema): boolean {
  return branchesOf(schema).some(
    (b) => b.const === null || (Array.isArray(b.enum) && b.enum.includes(null)) || (b !== schema && declaredTypes(b).size === 0),
  );
}

function repairObject(schema: Schema, obj: Record<string, unknown>, prefix: string, repairs: string[]): Repaired {
  const props = asSchema(schema.properties);
  if (!props) return { value: obj, changed: false };
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === "string") : []);
  let out: Record<string, unknown> | undefined;
  for (const [key, val] of Object.entries(obj)) {
    const sub = asSchema(props[key]);
    if (!sub) continue;
    const path = prefix === "" ? key : `${prefix}.${key}`;
    const types = declaredTypes(sub);
    // `null` (or the text "null" where text is not a valid value) for an optional property means "absent".
    // An untyped position (or a `const`/`enum` that lists null) takes null as a value.
    const isNullish =
      (val === null && types.size > 0 && !types.has("null") && !allowsNull(sub)) ||
      (typeof val === "string" && val.trim() === "null" && types.size > 0 && !types.has("string") && !types.has("enum"));
    if (isNullish && !required.has(key)) {
      out ??= { ...obj };
      delete out[key];
      repairs.push(`${path}:null->removed`);
      continue;
    }
    const r = repairValue(sub, val, path, repairs);
    if (r.changed) {
      out ??= { ...obj };
      out[key] = r.value;
    }
  }
  return out ? { value: out, changed: true } : { value: obj, changed: false };
}

/**
 * Repairs the arguments of one tool call against the tool's parameter schema (TypeBox and MCP both
 * produce plain JSON Schema). Returns the same `args` object and no repairs when nothing needed fixing.
 */
export function repairArgs(schema: JsonSchema, args: Record<string, unknown>): RepairResult {
  const repairs: string[] = [];
  const r = repairObject(schema, args, "", repairs);
  return r.changed ? { args: r.value as Record<string, unknown>, repairs } : { args, repairs: [] };
}

/** Argument names the schema does not declare (empty when it allows extras or declares no properties). */
export function unknownArgNames(schema: JsonSchema, args: Record<string, unknown>): string[] {
  const props = asSchema(schema.properties);
  if (!props) return [];
  if (schema.additionalProperties === true || asSchema(schema.additionalProperties) !== undefined) return [];
  if (asSchema(schema.patternProperties) !== undefined) return [];
  return Object.keys(args).filter((k) => !(k in props));
}

/** The names of the properties a schema declares (for "Valid: a, b" messages). */
export function declaredArgNames(schema: JsonSchema): string[] {
  const props = asSchema(schema.properties);
  return props ? Object.keys(props) : [];
}

function normalizeName(name: string): string {
  let n = name.trim().toLowerCase();
  n = n.replace(/^(functions|function|tools|tool)[._:/]+/, "");
  return n.replace(/[-\s.]+/g, "_");
}

/** Optimal-string-alignment distance (insert, delete, substitute, adjacent swap), bounded. */
function osa(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
  for (let i = 0; i < rows; i++) d[i]![0] = i;
  for (let j = 0; j < cols; j++) d[0]![j] = j;
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, d[i - 2]![j - 2]! + 1);
      d[i]![j] = v;
    }
  }
  return d[a.length]![b.length]!;
}

/**
 * A suggestion for a tool name the model got wrong: the same name after normalising case, `-`/`_`
 * and a `functions.` prefix, or the one name within a small edit distance (a typo). Only when
 * exactly one candidate qualifies; otherwise undefined.
 */
export function suggestToolName(name: string, known: readonly string[]): string | undefined {
  const target = normalizeName(name);
  if (target === "") return undefined;
  const exact = known.filter((k) => normalizeName(k) === target);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return undefined;
  const maxDist = target.length >= 7 ? 2 : target.length >= 3 ? 1 : 0;
  if (maxDist === 0) return undefined;
  let best = Infinity;
  let bestNames: string[] = [];
  for (const k of known) {
    const dist = osa(target, normalizeName(k));
    if (dist > maxDist) continue;
    if (dist < best) {
      best = dist;
      bestNames = [k];
    } else if (dist === best) bestNames.push(k);
  }
  return bestNames.length === 1 ? bestNames[0] : undefined;
}
