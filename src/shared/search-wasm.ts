// Lazy synchronous loader and C-ABI bridge for Blood's `karsa_search.wasm`.
// Falls back cleanly to pure TypeScript when the WebAssembly artifact is absent or unusable.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

interface SearchWasmExports {
  memory: WebAssembly.Memory;
  __wasm_call_ctors?: () => void;
  blood_alloc(size: number, align: number): number;
  blood_free(ptr: number, size: number): void;
  bsrch_ping(): number;
  bsrch_store_new(): bigint;
  bsrch_store_free(store: bigint): number;
  bsrch_glob_compile(store: bigint, patPtr: number, patLen: number): bigint;
  bsrch_glob_match(store: bigint, handle: bigint, textPtr: number, textLen: number): number;
  bsrch_glob_free(store: bigint, handle: bigint): number;
  bsrch_wildcard_compile(store: bigint, patPtr: number, patLen: number, ignoreCase: number): bigint;
  bsrch_wildcard_match(store: bigint, handle: bigint, textPtr: number, textLen: number): number;
  bsrch_wildcard_free(store: bigint, handle: bigint): number;
  bsrch_gitignore_parse(textPtr: number, textLen: number, outPtr: number, outCap: number, outLenPtr: number): number;
  bsrch_extract_outline(
    langCode: number,
    textPtr: number,
    textLen: number,
    maxSymbols: number,
    afterLine: number,
    outPtr: number,
    outCap: number,
    outLenPtr: number,
  ): number;
  bsrch_looks_binary(bufPtr: number, bufLen: number): number;
  bsrch_grep_literal(
    hayPtr: number,
    hayLen: number,
    needlePtr: number,
    needleLen: number,
    caseSensitive: number,
    outPtr: number,
    outCap: number,
    outLenPtr: number,
  ): number;
  bsrch_regex_compile(store: bigint, patPtr: number, patLen: number, caseSensitive: number, multiline: number): bigint;
  bsrch_regex_grep(
    store: bigint,
    handle: bigint,
    hayPtr: number,
    hayLen: number,
    outPtr: number,
    outCap: number,
    outLenPtr: number,
  ): number;
  bsrch_regex_free(store: bigint, handle: bigint): number;
}

interface WasmRuntime {
  exports: SearchWasmExports;
  store: bigint;
  outLenPtr: number;
  inPtr: number;
  inCap: number;
  auxPtr: number;
  auxCap: number;
  outPtr: number;
  outCap: number;
}

const DEFAULT_IN_CAP = 64 * 1024;
const DEFAULT_AUX_CAP = 4 * 1024;
const DEFAULT_OUT_CAP = 64 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

let wasmPathOverride: string | undefined;
let forceFallback = false;
let runtime: WasmRuntime | "disabled" | undefined;
let generation = 0;

function defaultWasmPath(): string {
  return join(import.meta.dir, "..", "..", "blood", "karsa_search", "karsa_search.wasm");
}

function allocChecked(e: SearchWasmExports, size: number, align = 16): number {
  const ptr = e.blood_alloc(size, align) >>> 0;
  if (ptr === 0) throw new Error("blood_alloc failed");
  return ptr;
}

function initRuntime(): WasmRuntime | undefined {
  if (forceFallback || runtime === "disabled") return undefined;
  if (runtime !== undefined) return runtime;
  const wasmPath = wasmPathOverride ?? defaultWasmPath();
  if (!existsSync(wasmPath)) {
    runtime = "disabled";
    return undefined;
  }
  try {
    const bytes = readFileSync(wasmPath);
    const mod = new WebAssembly.Module(bytes);
    const inst = new WebAssembly.Instance(mod, {});
    const e = inst.exports as unknown as SearchWasmExports;
    e.__wasm_call_ctors?.();
    if (e.bsrch_ping() !== 42) {
      runtime = "disabled";
      return undefined;
    }
    const store = e.bsrch_store_new();
    if (store === 0n) {
      runtime = "disabled";
      return undefined;
    }
    const outLenPtr = allocChecked(e, 4, 4);
    const inPtr = allocChecked(e, DEFAULT_IN_CAP, 16);
    const auxPtr = allocChecked(e, DEFAULT_AUX_CAP, 16);
    const outPtr = allocChecked(e, DEFAULT_OUT_CAP, 16);
    generation++;
    runtime = {
      exports: e,
      store,
      outLenPtr,
      inPtr,
      inCap: DEFAULT_IN_CAP,
      auxPtr,
      auxCap: DEFAULT_AUX_CAP,
      outPtr,
      outCap: DEFAULT_OUT_CAP,
    };
    return runtime;
  } catch {
    runtime = "disabled";
    return undefined;
  }
}

function disableRuntime(): void {
  runtime = "disabled";
}

function withInputBytes<R>(rt: WasmRuntime, bytes: Uint8Array, fn: (ptr: number, len: number) => R): R {
  const len = bytes.byteLength;
  if (len === 0) return fn(0, 0);
  if (len <= rt.inCap) {
    new Uint8Array(rt.exports.memory.buffer, rt.inPtr, len).set(bytes);
    return fn(rt.inPtr, len);
  }
  const temp = allocChecked(rt.exports, len, 16);
  try {
    new Uint8Array(rt.exports.memory.buffer, temp, len).set(bytes);
    return fn(temp, len);
  } finally {
    if (runtime === rt) {
      try {
        rt.exports.blood_free(temp, len);
      } catch {
        disableRuntime();
      }
    }
  }
}

function withAuxBytes<R>(rt: WasmRuntime, bytes: Uint8Array, fn: (ptr: number, len: number) => R): R {
  const len = bytes.byteLength;
  if (len === 0) return fn(0, 0);
  if (len <= rt.auxCap) {
    new Uint8Array(rt.exports.memory.buffer, rt.auxPtr, len).set(bytes);
    return fn(rt.auxPtr, len);
  }
  const temp = allocChecked(rt.exports, len, 16);
  try {
    new Uint8Array(rt.exports.memory.buffer, temp, len).set(bytes);
    return fn(temp, len);
  } finally {
    if (runtime === rt) {
      try {
        rt.exports.blood_free(temp, len);
      } catch {
        disableRuntime();
      }
    }
  }
}

function callWithOutput(
  rt: WasmRuntime,
  invoke: (outPtr: number, outCap: number, outLenPtr: number) => number,
): { status: number; payload?: Uint8Array } {
  const status = invoke(rt.outPtr, rt.outCap, rt.outLenPtr);
  if (status < 0) return { status };
  const view = new DataView(rt.exports.memory.buffer);
  const needed = view.getUint32(rt.outLenPtr, true);
  if (status === 0) {
    const copy = new Uint8Array(needed);
    if (needed > 0) copy.set(new Uint8Array(rt.exports.memory.buffer, rt.outPtr, needed));
    return { status: 0, payload: copy };
  }
  if (needed === 0) return { status: 0, payload: new Uint8Array(0) };
  const bigPtr = allocChecked(rt.exports, needed, 16);
  try {
    const retry = invoke(bigPtr, needed, rt.outLenPtr);
    if (retry !== 0) return { status: retry };
    const actual = new DataView(rt.exports.memory.buffer).getUint32(rt.outLenPtr, true);
    const copy = new Uint8Array(actual);
    if (actual > 0) copy.set(new Uint8Array(rt.exports.memory.buffer, bigPtr, actual));
    return { status: 0, payload: copy };
  } finally {
    if (runtime === rt) {
      try {
        rt.exports.blood_free(bigPtr, needed);
      } catch {
        disableRuntime();
      }
    }
  }
}

interface HandleRecord {
  gen: number;
  store: bigint;
  handle: bigint;
  kind: "glob" | "wildcard" | "regex";
}

const handleRegistry =
  typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry<HandleRecord>((rec) => {
        if (runtime === undefined || runtime === "disabled" || rec.gen !== generation) return;
        try {
          if (rec.kind === "glob") runtime.exports.bsrch_glob_free(rec.store, rec.handle);
          else if (rec.kind === "wildcard") runtime.exports.bsrch_wildcard_free(rec.store, rec.handle);
          else runtime.exports.bsrch_regex_free(rec.store, rec.handle);
        } catch {
          disableRuntime();
        }
      })
    : undefined;

export function isSearchWasmAvailable(): boolean {
  return initRuntime() !== undefined;
}

export function setSearchWasmTestConfig(opts: { path?: string; forceFallback?: boolean }): void {
  wasmPathOverride = opts.path;
  forceFallback = opts.forceFallback === true;
  runtime = undefined;
}

export interface WasmMatcher {
  (text: string): boolean;
  dispose?: () => void;
}

export function compileWasmGlob(pattern: string, fallback: (text: string) => boolean): WasmMatcher | undefined {
  const rt = initRuntime();
  if (!rt) return undefined;
  let handle: bigint;
  const gen = generation;
  try {
    handle = withInputBytes(rt, encoder.encode(pattern), (ptr, len) => rt.exports.bsrch_glob_compile(rt.store, ptr, len));
  } catch {
    disableRuntime();
    return undefined;
  }
  if (handle === 0n) return undefined;
  let freed = false;
  const matcher: WasmMatcher = (text: string): boolean => {
    if (freed || runtime !== rt || generation !== gen) return fallback(text);
    try {
      const rc = withInputBytes(rt, encoder.encode(text), (ptr, len) =>
        rt.exports.bsrch_glob_match(rt.store, handle, ptr, len),
      );
      if (rc === 1) return true;
      if (rc === 0) return false;
      return fallback(text);
    } catch {
      disableRuntime();
      return fallback(text);
    }
  };
  matcher.dispose = () => {
    if (freed) return;
    freed = true;
    handleRegistry?.unregister(matcher);
    if (runtime === rt && generation === gen) {
      try {
        rt.exports.bsrch_glob_free(rt.store, handle);
      } catch {
        disableRuntime();
      }
    }
  };
  handleRegistry?.register(matcher, { gen, store: rt.store, handle, kind: "glob" }, matcher);
  return matcher;
}

export function compileWasmWildcard(
  pattern: string,
  ignoreCase: boolean,
  fallback: (text: string) => boolean,
): WasmMatcher | undefined {
  const rt = initRuntime();
  if (!rt) return undefined;
  let handle: bigint;
  const gen = generation;
  try {
    handle = withInputBytes(rt, encoder.encode(pattern), (ptr, len) =>
      rt.exports.bsrch_wildcard_compile(rt.store, ptr, len, ignoreCase ? 1 : 0),
    );
  } catch {
    disableRuntime();
    return undefined;
  }
  if (handle === 0n) return undefined;
  let freed = false;
  const matcher: WasmMatcher = (text: string): boolean => {
    if (freed || runtime !== rt || generation !== gen) return fallback(text);
    try {
      const rc = withInputBytes(rt, encoder.encode(text), (ptr, len) =>
        rt.exports.bsrch_wildcard_match(rt.store, handle, ptr, len),
      );
      if (rc === 1) return true;
      if (rc === 0) return false;
      return fallback(text);
    } catch {
      disableRuntime();
      return fallback(text);
    }
  };
  matcher.dispose = () => {
    if (freed) return;
    freed = true;
    handleRegistry?.unregister(matcher);
    if (runtime === rt && generation === gen) {
      try {
        rt.exports.bsrch_wildcard_free(rt.store, handle);
      } catch {
        disableRuntime();
      }
    }
  };
  handleRegistry?.register(matcher, { gen, store: rt.store, handle, kind: "wildcard" }, matcher);
  return matcher;
}

export interface WasmGitignoreRule {
  line: string;
  pattern: string;
  anchored: boolean;
  dirOnly: boolean;
}

export function parseWasmGitignore(text: string): WasmGitignoreRule[] | undefined {
  const rt = initRuntime();
  if (!rt) return undefined;
  try {
    const res = withInputBytes(rt, encoder.encode(text), (inPtr, inLen) =>
      callWithOutput(rt, (outPtr, outCap, outLenPtr) =>
        rt.exports.bsrch_gitignore_parse(inPtr, inLen, outPtr, outCap, outLenPtr),
      ),
    );
    if (res.status !== 0 || !res.payload) return undefined;
    const buf = res.payload;
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let pos = 0;
    const count = dv.getUint32(pos, true);
    pos += 4;
    const rules: WasmGitignoreRule[] = new Array(count);
    for (let i = 0; i < count; i++) {
      const flags = buf[pos++]!;
      const lineLen = dv.getUint32(pos, true);
      pos += 4;
      const line = decoder.decode(buf.subarray(pos, pos + lineLen));
      pos += lineLen;
      const patLen = dv.getUint32(pos, true);
      pos += 4;
      const pattern = decoder.decode(buf.subarray(pos, pos + patLen));
      pos += patLen;
      rules[i] = { line, pattern, anchored: (flags & 1) !== 0, dirOnly: (flags & 2) !== 0 };
    }
    return rules;
  } catch {
    disableRuntime();
    return undefined;
  }
}

export interface WasmOutlineSymbol {
  name: string;
  kind: string;
  line: number;
}

const OUTLINE_KINDS = ["class", "interface", "type", "enum", "fn", "const", "def", "struct", "trait", "impl"] as const;

export function extractWasmOutline(
  langCode: 1 | 2 | 3 | 4,
  text: string,
  maxSymbols: number,
  afterLine: number,
): WasmOutlineSymbol[] | undefined {
  const rt = initRuntime();
  if (!rt) return undefined;
  try {
    const res = withInputBytes(rt, encoder.encode(text), (inPtr, inLen) =>
      callWithOutput(rt, (outPtr, outCap, outLenPtr) =>
        rt.exports.bsrch_extract_outline(langCode, inPtr, inLen, maxSymbols, afterLine, outPtr, outCap, outLenPtr),
      ),
    );
    if (res.status !== 0 || !res.payload) return undefined;
    const buf = res.payload;
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let pos = 0;
    const count = dv.getUint32(pos, true);
    pos += 4;
    const out: WasmOutlineSymbol[] = new Array(count);
    for (let i = 0; i < count; i++) {
      const line = dv.getUint32(pos, true);
      pos += 4;
      const kindId = buf[pos++]!;
      const nameLen = dv.getUint32(pos, true);
      pos += 4;
      const name = decoder.decode(buf.subarray(pos, pos + nameLen));
      pos += nameLen;
      out[i] = { name, kind: OUTLINE_KINDS[kindId] ?? "fn", line };
    }
    return out;
  } catch {
    disableRuntime();
    return undefined;
  }
}

export interface WasmLineHit {
  line: number;
  column: () => number;
}

function decodeLineHits(buf: Uint8Array): WasmLineHit[] {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = dv.getUint32(0, true);
  const out: WasmLineHit[] = new Array(count);
  let pos = 4;
  for (let i = 0; i < count; i++) {
    const line = dv.getUint32(pos, true);
    const col = dv.getUint32(pos + 4, true);
    pos += 8;
    out[i] = { line, column: () => col };
  }
  return out;
}

export function grepWasmLiteral(hay: Uint8Array, needle: string, caseSensitive: boolean): WasmLineHit[] | undefined {
  const rt = initRuntime();
  if (!rt) return undefined;
  try {
    const needleBytes = encoder.encode(needle);
    const res = withInputBytes(rt, hay, (hayPtr, hayLen) =>
      withAuxBytes(rt, needleBytes, (needlePtr, needleLen) =>
        callWithOutput(rt, (outPtr, outCap, outLenPtr) =>
          rt.exports.bsrch_grep_literal(hayPtr, hayLen, needlePtr, needleLen, caseSensitive ? 1 : 0, outPtr, outCap, outLenPtr),
        ),
      ),
    );
    if (res.status !== 0 || !res.payload) return undefined;
    return decodeLineHits(res.payload);
  } catch {
    disableRuntime();
    return undefined;
  }
}

export interface WasmCompiledRegex {
  matchBytes(hay: Uint8Array): WasmLineHit[] | undefined;
  close(): void;
}

export function compileWasmRegex(pattern: string, caseSensitive: boolean, multiline: boolean): WasmCompiledRegex | undefined {
  const rt = initRuntime();
  if (!rt) return undefined;
  let handle: bigint;
  const gen = generation;
  try {
    handle = withInputBytes(rt, encoder.encode(pattern), (ptr, len) =>
      rt.exports.bsrch_regex_compile(rt.store, ptr, len, caseSensitive ? 1 : 0, multiline ? 1 : 0),
    );
  } catch {
    disableRuntime();
    return undefined;
  }
  if (handle === 0n) return undefined;
  let closed = false;
  const compiled: WasmCompiledRegex = {
    matchBytes(hay: Uint8Array): WasmLineHit[] | undefined {
      if (closed || runtime !== rt || generation !== gen) return undefined;
      try {
        const res = withInputBytes(rt, hay, (hayPtr, hayLen) =>
          callWithOutput(rt, (outPtr, outCap, outLenPtr) =>
            rt.exports.bsrch_regex_grep(rt.store, handle, hayPtr, hayLen, outPtr, outCap, outLenPtr),
          ),
        );
        if (res.status !== 0 || !res.payload) return undefined;
        return decodeLineHits(res.payload);
      } catch {
        disableRuntime();
        return undefined;
      }
    },
    close(): void {
      if (closed) return;
      closed = true;
      handleRegistry?.unregister(compiled);
      if (runtime === rt && generation === gen) {
        try {
          rt.exports.bsrch_regex_free(rt.store, handle);
        } catch {
          disableRuntime();
        }
      }
    },
  };
  handleRegistry?.register(compiled, { gen, store: rt.store, handle, kind: "regex" }, compiled);
  return compiled;
}
