import { afterEach, describe, expect, test } from "bun:test";
import { isPermsWasmActive, setPermsWasmPathForTest, wasmIsCompound } from "../../src/permissions/perms-wasm";
import { kernelFailed, onKernelFailure, resetKernelStatusForTest } from "../../src/shared/kernel-status";

afterEach(resetKernelStatusForTest);

describe("failed native kernels", () => {
  test("one that fails is said once, to the newest listener", () => {
    const first: string[] = [];
    const second: string[] = [];
    const offFirst = onKernelFailure((m) => first.push(m));
    const offSecond = onKernelFailure((m) => second.push(m));
    kernelFailed("search");
    kernelFailed("search");
    offSecond();
    kernelFailed("compute");
    offFirst();
    expect(second).toEqual([expect.stringContaining("search kernel failed")]);
    expect(first).toEqual([expect.stringContaining("compute kernel failed")]);
  });

  test("a failure before anyone listens is said to the first listener", () => {
    kernelFailed("permissions");
    const heard: string[] = [];
    onKernelFailure((m) => heard.push(m))();
    onKernelFailure((m) => heard.push(m))();
    expect(heard).toEqual([expect.stringContaining("permissions kernel failed")]);
  });

  test("a kernel that traps is switched off and reported", () => {
    const heard: string[] = [];
    const off = onKernelFailure((m) => heard.push(m));
    const real = WebAssembly.Instance;
    setPermsWasmPathForTest(undefined);
    try {
      // The real module, but its first call traps the way a WASM trap does.
      WebAssembly.Instance = function (mod: WebAssembly.Module) {
        const exports = { ...new real(mod, {}).exports };
        exports.karsa_perms_is_compound = () => {
          throw new WebAssembly.RuntimeError("unreachable");
        };
        return { exports };
      } as unknown as typeof WebAssembly.Instance;
      setPermsWasmPathForTest(Bun.resolveSync("../../blood/karsa_perms/karsa_perms.wasm", import.meta.dir));
      expect(isPermsWasmActive()).toBe(true);
      expect(wasmIsCompound("a; b")).toBeUndefined();
      expect(isPermsWasmActive()).toBe(false);
      expect(heard).toHaveLength(1);
    } finally {
      WebAssembly.Instance = real;
      setPermsWasmPathForTest(undefined);
      off();
    }
    expect(isPermsWasmActive()).toBe(true);
  });
});
