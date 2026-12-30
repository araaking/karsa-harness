import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileRuleStore, createMemoryRuleStore } from "../../src/permissions";

const root = mkdtempSync(join(tmpdir(), "karsa-perm-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const fresh = (): string => join(root, `t${n++}`, "nested", "permissions.json");

describe("file rule store", () => {
  test("missing file is an empty store, with no error", () => {
    const errors: Error[] = [];
    const store = createFileRuleStore(fresh(), { onError: (e) => errors.push(e) });
    expect(store.list()).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("round trip: add creates the parent directory and a new store reads it back", () => {
    const file = fresh();
    const a = createFileRuleStore(file);
    a.add({ kind: "bash_prefix", prefix: "git status" });
    a.add({ kind: "tool", tool: "mystery" });
    a.add({ kind: "tool_in_cwd", tool: "write", cwd: "/work/proj" });
    a.add({ kind: "bash_prefix", prefix: "git status" }); // duplicate
    const onDisk = JSON.parse(readFileSync(file, "utf8"));
    expect(onDisk.version).toBe(1);
    expect(onDisk.rules).toHaveLength(3);
    const b = createFileRuleStore(file);
    expect(b.list()).toEqual([
      { kind: "bash_prefix", prefix: "git status" },
      { kind: "tool", tool: "mystery" },
      { kind: "tool_in_cwd", tool: "write", cwd: "/work/proj" },
    ]);
  });

  test.skipIf(process.platform === "win32")("the file is private to the owner (0600), also when it replaces a looser one", () => {
    const file = fresh();
    const store = createFileRuleStore(file);
    store.add({ kind: "tool", tool: "note" });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    chmodSync(file, 0o644);
    store.add({ kind: "tool", tool: "other" });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("corrupt JSON is treated as empty and reported once", () => {
    const file = fresh();
    createFileRuleStore(file).add({ kind: "tool", tool: "x" });
    writeFileSync(file, "{ not json");
    const errors: Error[] = [];
    const store = createFileRuleStore(file, { onError: (e) => errors.push(e) });
    expect(store.list()).toEqual([]);
    expect(store.list()).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain("corrupt");
  });

  test("wrong shape or version is corrupt; bad entries are dropped", () => {
    const file = fresh();
    createFileRuleStore(file).add({ kind: "tool", tool: "x" });
    writeFileSync(file, JSON.stringify({ version: 2, rules: [] }));
    const errors: Error[] = [];
    expect(createFileRuleStore(file, { onError: (e) => errors.push(e) }).list()).toEqual([]);
    expect(errors).toHaveLength(1);

    writeFileSync(file, JSON.stringify({ version: 1, rules: [{ kind: "tool", tool: "ok" }, { kind: "bogus" }, 7, { kind: "bash_prefix" }] }));
    const store = createFileRuleStore(file);
    expect(store.list()).toEqual([{ kind: "tool", tool: "ok" }]);
  });

  test("a corrupt file does not stop adding; the next write replaces it", () => {
    const file = fresh();
    createFileRuleStore(file).add({ kind: "tool", tool: "x" });
    writeFileSync(file, "garbage");
    const store = createFileRuleStore(file, { onError: () => {} });
    store.add({ kind: "tool", tool: "y" });
    expect(createFileRuleStore(file).list()).toEqual([{ kind: "tool", tool: "y" }]);
  });

  test("a corrupt file is kept as a copy before it is replaced", () => {
    const file = fresh();
    createFileRuleStore(file).add({ kind: "tool", tool: "x" });
    writeFileSync(file, '{ "version": 1, "rules": [ half');
    createFileRuleStore(file).add({ kind: "tool", tool: "y" });
    expect(readFileSync(`${file}.corrupt`, "utf8")).toBe('{ "version": 1, "rules": [ half');
    if (process.platform !== "win32") expect(statSync(`${file}.corrupt`).mode & 0o777).toBe(0o600);
  });

  test("a rule taken out of the file stops counting in a store that is already open", () => {
    const file = fresh();
    const store = createFileRuleStore(file);
    store.add({ kind: "bash_prefix", prefix: "git push" });
    store.add({ kind: "tool", tool: "keep" });
    writeFileSync(file, JSON.stringify({ version: 1, rules: [{ kind: "tool", tool: "keep" }] }));
    expect(store.list()).toEqual([{ kind: "tool", tool: "keep" }]);
    // ...and the next answer does not write it back.
    store.add({ kind: "tool", tool: "new" });
    expect(JSON.parse(readFileSync(file, "utf8")).rules).toEqual([{ kind: "tool", tool: "keep" }, { kind: "tool", tool: "new" }]);
    rmSync(file);
    expect(store.list()).toEqual([]);
  });

  test("two sessions of one project keep each other's rules", () => {
    const file = fresh();
    const a = createFileRuleStore(file);
    const b = createFileRuleStore(file);
    expect([a.list(), b.list()]).toEqual([[], []]);
    a.add({ kind: "tool", tool: "a" });
    b.add({ kind: "tool", tool: "b" });
    a.add({ kind: "tool", tool: "c" });
    const all = ["a", "b", "c"].map((tool) => ({ kind: "tool", tool }) as const);
    expect(a.list()).toEqual(all);
    expect(b.list()).toEqual(all);
  });

  test("an unreadable or corrupt file is reported once, and again after it changed", () => {
    const file = fresh();
    const errors: Error[] = [];
    const store = createFileRuleStore(file, { onError: (e) => errors.push(e) });
    store.add({ kind: "tool", tool: "x" });
    writeFileSync(file, "broken");
    store.list();
    store.list();
    expect(errors).toHaveLength(1);
    writeFileSync(file, "broken differently");
    store.list();
    expect(errors).toHaveLength(2);
    rmSync(file);
    mkdirSync(file); // reading a folder fails
    store.list();
    store.list();
    expect(errors).toHaveLength(3);
    expect(store.list()).toEqual([]);
    expect(() => store.add({ kind: "tool", tool: "y" })).toThrow("cannot be read");
  });

  test("writes are atomic: no temp files are left behind and the file is always valid JSON", () => {
    const file = fresh();
    const store = createFileRuleStore(file);
    for (let i = 0; i < 20; i++) {
      store.add({ kind: "bash_prefix", prefix: `cmd${i}` });
      expect(() => JSON.parse(readFileSync(file, "utf8"))).not.toThrow();
    }
    const dir = join(file, "..");
    expect(readdirSync(dir)).toEqual(["permissions.json"]);
  });

  test("a failed write throws and leaves no temp file behind", () => {
    const file = fresh();
    const store = createFileRuleStore(file);
    store.add({ kind: "tool", tool: "x" });
    // Make the final rename fail by putting a directory where the file must go.
    rmSync(file);
    mkdirSync(file);
    expect(() => store.add({ kind: "tool", tool: "y" })).toThrow();
    expect(readdirSync(join(file, ".."))).toEqual(["permissions.json"]);
  });

  test("a store whose directory cannot be created throws from add", () => {
    const blocker = join(root, "blocker");
    writeFileSync(blocker, "i am a file");
    const store = createFileRuleStore(join(blocker, "sub", "permissions.json"));
    expect(() => store.add({ kind: "tool", tool: "x" })).toThrow();
  });

  test("a failing onError callback is swallowed", () => {
    const file = fresh();
    createFileRuleStore(file).add({ kind: "tool", tool: "x" });
    writeFileSync(file, "nope");
    const store = createFileRuleStore(file, {
      onError: () => {
        throw new Error("reporter broke");
      },
    });
    expect(store.list()).toEqual([]);
  });
});

describe("memory rule store", () => {
  test("add, list and de-duplicate", () => {
    const s = createMemoryRuleStore();
    s.add({ kind: "tool", tool: "a" });
    s.add({ kind: "tool", tool: "a" });
    expect(s.list()).toEqual([{ kind: "tool", tool: "a" }]);
  });
});
