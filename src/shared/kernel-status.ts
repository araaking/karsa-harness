// The native (WASM) kernels each have a TypeScript fallback. One that fails while it runs is switched
// off for the whole process, with the same answers but slower: said once per kernel, not silently.

export type KernelName = "search" | "compute" | "permissions";

const failed = new Set<KernelName>();
const unsaid: string[] = [];
const listeners: ((message: string) => void)[] = [];

/** A kernel trapped and its fallback takes over for good. */
export function kernelFailed(name: KernelName): void {
  if (failed.has(name)) return;
  failed.add(name);
  const message = `the native ${name} kernel failed and is off until Karsa restarts; slower built-in code does its work`;
  const listener = listeners.at(-1);
  if (listener) listener(message);
  else unsaid.push(message);
}

/** Hears of kernels that fail (the newest listener does), and of those nobody has heard of yet. */
export function onKernelFailure(listener: (message: string) => void): () => void {
  listeners.push(listener);
  for (const message of unsaid.splice(0)) listener(message);
  return () => {
    const at = listeners.indexOf(listener);
    if (at >= 0) listeners.splice(at, 1);
  };
}

export function resetKernelStatusForTest(): void {
  failed.clear();
  unsaid.length = 0;
}
