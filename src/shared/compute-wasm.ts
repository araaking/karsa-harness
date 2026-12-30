// Lazy synchronous WebAssembly loader for Blood compute kernels (`blood/karsa_compute`).
// Headless: reads the imported `.wasm` file via `node:fs` without touching process env or stdout/stderr.

import { readFileSync } from "node:fs";
import computeWasm from "../../blood/karsa_compute/karsa_compute.wasm" with { type: "file" };
import { kernelFailed } from "./kernel-status";

interface ComputeWasmExports {
  memory: WebAssembly.Memory;
  __wasm_call_ctors?: () => void;
  blood_alloc: (size: number, align: number) => number;
  blood_free: (ptr: number, size: number) => void;
  karsa_fold_typographic: (inPtr: number, inLen: number, outPtr: number, outLen: number) => number;
  karsa_edit_match: (inPtr: number, inLen: number, outPtr: number, outLen: number) => number;
  karsa_edit_replacement: (inPtr: number, inLen: number, outPtr: number, outLen: number) => number;
  karsa_diff_patch: (inPtr: number, inLen: number, outPtr: number, outLen: number) => number;
  karsa_diff_hunks: (inPtr: number, inLen: number, outPtr: number, outLen: number) => number;
  karsa_diff_render: (inPtr: number, inLen: number, outPtr: number, outLen: number) => number;
  karsa_bm25_tokenize: (inPtr: number, inLen: number, outPtr: number, outLen: number) => number;
  karsa_bm25_rank: (inPtr: number, inLen: number, outPtr: number, outLen: number) => number;
  karsa_redact_secrets: (inPtr: number, inLen: number, outPtr: number, outLen: number) => number;
}

export type ComputeKernel =
  | "karsa_fold_typographic"
  | "karsa_edit_match"
  | "karsa_edit_replacement"
  | "karsa_diff_patch"
  | "karsa_diff_hunks"
  | "karsa_diff_render"
  | "karsa_bm25_tokenize"
  | "karsa_bm25_rank"
  | "karsa_redact_secrets";

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

let wasmEnabled = true;
let wasmPathOverride: string | undefined;
let state: "unloaded" | "ready" | "unavailable" = "unloaded";
let exportsCache: ComputeWasmExports | null = null;

export function hasLoneSurrogate(s: string): boolean {
  return LONE_SURROGATE_RE.test(s);
}

export function encodeUtf8(s: string): Uint8Array {
  return textEncoder.encode(s);
}

export function decodeUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

/** Test-only toggle to exercise the pure-TS fallback or reset lazy loading. */
export function setComputeWasmEnabledForTest(enabled: boolean, wasmPath?: string): void {
  wasmEnabled = enabled;
  wasmPathOverride = wasmPath;
  state = "unloaded";
  exportsCache = null;
}

export function getComputeWasmStateForTest(): "unloaded" | "ready" | "unavailable" {
  return state;
}

function getExports(): ComputeWasmExports | null {
  if (!wasmEnabled) return null;
  if (state === "ready") return exportsCache;
  if (state === "unavailable") return null;
  try {
    const bytes = readFileSync(wasmPathOverride ?? computeWasm);
    const mod = new WebAssembly.Module(bytes);
    const instance = new WebAssembly.Instance(mod, {});
    const raw = instance.exports as unknown as Partial<ComputeWasmExports>;
    if (
      !(raw.memory instanceof WebAssembly.Memory) ||
      typeof raw.blood_alloc !== "function" ||
      typeof raw.blood_free !== "function" ||
      typeof raw["karsa_fold_typographic"] !== "function" ||
      typeof raw["karsa_edit_match"] !== "function" ||
      typeof raw["karsa_edit_replacement"] !== "function" ||
      typeof raw["karsa_diff_patch"] !== "function" ||
      typeof raw["karsa_diff_hunks"] !== "function" ||
      typeof raw["karsa_diff_render"] !== "function" ||
      typeof raw["karsa_bm25_tokenize"] !== "function" ||
      typeof raw["karsa_bm25_rank"] !== "function" ||
      typeof raw["karsa_redact_secrets"] !== "function"
    ) {
      state = "unavailable";
      return null;
    }
    if (typeof raw.__wasm_call_ctors === "function") {
      raw.__wasm_call_ctors();
    }
    exportsCache = raw as ComputeWasmExports;
    state = "ready";
    return exportsCache;
  } catch {
    state = "unavailable";
    exportsCache = null;
    return null;
  }
}

/** Whether the compute kernels are usable; loads them on first call. */
export function isComputeWasmActive(): boolean {
  return getExports() !== null;
}

/**
 * Invokes a Blood WASM compute kernel using `(inPtr, inLen, outPtr, outCap) -> neededLen`.
 * Recreates typed views from `memory.buffer` after every WASM call in case `memory.grow` runs.
 * Returns `null` when WASM is unavailable or traps so callers fall back cleanly to TS.
 */
export function callComputeWasm<T>(
  kernel: ComputeKernel,
  input: Uint8Array,
  initialOutCap: number,
  decode: (bytes: Uint8Array) => T,
): T | null {
  const e = getExports();
  if (!e) return null;
  const fn = e[kernel];
  let inPtr = 0;
  let outPtr = 0;
  let outCap = Math.max(256, initialOutCap);
  try {
    if (input.length > 0) {
      inPtr = e.blood_alloc(input.length, 16) >>> 0;
      if (inPtr === 0) return null;
      new Uint8Array(e.memory.buffer, inPtr, input.length).set(input);
    }
    outPtr = e.blood_alloc(outCap, 16) >>> 0;
    if (outPtr === 0) return null;

    let needed = fn(inPtr, input.length, outPtr, outCap) >>> 0;
    if (needed === 0xffffffff) return null;

    if (needed > outCap) {
      e.blood_free(outPtr, outCap);
      outPtr = 0;
      outCap = needed;
      outPtr = e.blood_alloc(outCap, 16) >>> 0;
      if (outPtr === 0) return null;
      needed = fn(inPtr, input.length, outPtr, outCap) >>> 0;
      if (needed === 0xffffffff || needed > outCap) return null;
    }

    const outView = new Uint8Array(e.memory.buffer, outPtr, needed);
    return decode(outView);
  } catch (err) {
    if (err instanceof WebAssembly.RuntimeError) {
      state = "unavailable";
      exportsCache = null;
      kernelFailed("compute");
    }
    return null;
  } finally {
    if (outPtr !== 0 && exportsCache === e) {
      try {
        e.blood_free(outPtr, outCap);
      } catch {
        // ignore if instance trapped
      }
    }
    if (inPtr !== 0 && exportsCache === e) {
      try {
        e.blood_free(inPtr, input.length);
      } catch {
        // ignore if instance trapped
      }
    }
  }
}

/** Tiny growable little-endian binary writer for ABI payloads. */
export class AbiWriter {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 0;

  constructor(initialCap = 256) {
    this.buf = new Uint8Array(Math.max(64, initialCap));
    this.view = new DataView(this.buf.buffer);
  }

  private ensure(extra: number): void {
    const need = this.pos + extra;
    if (need <= this.buf.length) return;
    let nextCap = this.buf.length * 2;
    while (nextCap < need) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  u8(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }

  u32(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  f64(v: number): void {
    this.ensure(8);
    this.view.setFloat64(this.pos, v, true);
    this.pos += 8;
  }

  lenBytes(bytes: Uint8Array): void {
    this.ensure(4 + bytes.length);
    this.view.setUint32(this.pos, bytes.length >>> 0, true);
    this.pos += 4;
    this.buf.set(bytes, this.pos);
    this.pos += bytes.length;
  }

  lenStr(s: string): void {
    this.lenBytes(textEncoder.encode(s));
  }

  finish(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
}

/** Little-endian binary reader over a WASM output view. */
export class AbiReader {
  private view: DataView;
  private pos = 0;

  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  u8(): number {
    const v = this.bytes[this.pos];
    if (v === undefined) throw new Error("ABI EOF");
    this.pos += 1;
    return v;
  }

  u32(): number {
    if (this.pos + 4 > this.bytes.length) throw new Error("ABI EOF");
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  f64(): number {
    if (this.pos + 8 > this.bytes.length) throw new Error("ABI EOF");
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  lenStr(): string {
    const len = this.u32();
    if (this.pos + len > this.bytes.length) throw new Error("ABI EOF");
    const s = textDecoder.decode(this.bytes.subarray(this.pos, this.pos + len));
    this.pos += len;
    return s;
  }

  restStr(): string {
    return textDecoder.decode(this.bytes.subarray(this.pos));
  }
}
